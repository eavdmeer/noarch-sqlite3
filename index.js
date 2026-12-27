const { spawn, execFileSync } = require('node:child_process');
const { createInterface } = require('node:readline');

const debug = require('debug')('noarch-sqlite3');
const semver = require('semver');

/* eslint class-methods-use-this: ["error", { "exceptMethods": [ "close" ] } ] */

const defaultOptions = {
  busyTimeout: 30000,
  enableForeignKeys: true,
  sqlite3Path: '/usr/bin/sqlite3',
  outputBufferSize: 1024 * 1024
};

// sqlite3 -json prints a result array with a newline between rows.
// readline also handles multibyte characters split across stdout chunks.
function readRows(stdout, onRow, reject)
{
  const lines = createInterface({ input: stdout, crlfDelay: Infinity });
  let pragma = true;
  let continuing = false;
  let failed = false;

  lines.on('line', line =>
  {
    const text = line.trim();
    if (failed || ! text) { return; }

    let rows;
    try
    {
      if ((! continuing && ! text.startsWith('[')) ||
        (! text.endsWith(',') && ! text.endsWith(']')))
      {
        throw new Error('Invalid result array');
      }
      const part = text.slice(continuing ? 0 : 1, -1);
      rows = JSON.parse(`[${part}]`);
      continuing = text.endsWith(',');
    }
    catch (ex)
    {
      failed = true;
      reject(new Error(`Failed to parse sqlite3 answer: ${ex.message}`));
      return;
    }

    // The first result set comes from PRAGMA busy_timeout.
    if (! pragma)
    {
      try
      {
        rows.forEach(onRow);
      }
      catch (ex)
      {
        failed = true;
        reject(ex);
      }
    }
    if (! continuing) { pragma = false; }
  });

  lines.on('close', () =>
  {
    if (continuing) { reject(new Error('Failed to parse incomplete sqlite3 answer')); }
  });
}

class Database
{
  #versionInfo;

  constructor(dbPath, options = {})
  {
    this.db = dbPath;
    this.options = { ...defaultOptions, ...options };

    debug(`new database helper for path ${this.db}`);
    debug(`options are: ${JSON.stringify(this.options, null, 2)}`);

    this.requiredVersion = '3.33.0';

    this.#versionInfo = {
      version: 'unknown',
      date: 'unknown',
      hash: 'unknown'
    };

    // Figure out what version of sqlite3 we have, if any!
    try
    {
      const stdout = execFileSync(this.options.sqlite3Path, [ '--version' ]);
      const parts = stdout.toString().split(' ');
      this.#versionInfo.version = parts[0];
      this.#versionInfo.date = `${parts[1]} ${parts[2]}`;
      this.#versionInfo.hash = parts[3];
    }
    catch (ex)
    {
      throw new Error(ex.code === 'ENOENT' ?
        `sqlite3 executable ${this.options.sqlite3Path} not found!` :
        `Unable to determine sqlite3 version! ${ex.message}`);
    }

    // Version sanity checks
    if (! semver.valid(this.#versionInfo.version))
    {
      throw new Error(`Invalid sqlite3 version detected: ${this.#versionInfo.version}`);
    }
    if (semver.lt(this.#versionInfo.version, this.requiredVersion))
    {
      throw new Error(`noarch-sqlite3 requires at least sqlite3 ${this.requiredVersion}. Found ${this.#versionInfo.version}`);
    }

    debug(`detected version: ${JSON.stringify(this.#versionInfo, null, 2)}`);
  }

  configure(name, value)
  {
    if (! Object.keys(this.options).includes(name))
    {
      throw new Error(`Invalid option: ${name}!`);
    }
    this.options[name] = value;
  }

  get versionInfo()
  {
    return this.#versionInfo;
  }

  static safe(data)
  {
    debug(`sanitize ${JSON.stringify(data)}`);
    const type = typeof data;
    return type === 'boolean' ? data ? 1 : 0 :
      type === 'number' ? data :
        type === 'string' ? data.replace(/'/g, '\'\'') :
          data instanceof Date ? data.toISOString() :
            `x'${Buffer.from(JSON.stringify(data), 'utf8').toString('hex')}'`;
  }

  static quote(data)
  {
    debug(`quote ${JSON.stringify(data)}`);
    return typeof data === 'string' && ! /^x'[0-9a-f]+'$/.test(data) ?
      `'${data}'` : data;
  }

  static expandArgs(...args)
  {
    // First argument is the query
    const query = args.shift();

    // Second argument may be an array with all values, an object with all
    // values or just the first of the parameter values
    const data = [ 'undefined', 'object' ].includes(typeof args[0]) ?
      args[0] instanceof Date ? args :
        args[0] : args;

    debug(`expanding ${query}/${JSON.stringify(data)}`);

    // Early out if we get no parameter values
    if (data === undefined ||
      data instanceof Array && data.length === 0 ||
      typeof data === 'object' && Object.keys(data).length === 0)
    {
      debug('no bind parameters detected, returning query');
      return query;
    }

    if (data instanceof Array)
    {
      debug('found array bind parameters');

      // Sanity check. We need as many data elements as bind parameters
      const bpars = (query.match(/\?/g) || []).length;
      if (data.length < bpars)
      {
        throw new Error(`Too few (${data.length}/${bpars}) bind parameter values)`);
      }
      else if (data.length > bpars)
      {
        throw new Error(`Too many (${data.length}/${bpars}) bind parameter values)`);
      }

      let i = 0;
      const result = query
        .replace(/\?/g, () => Database.quote(Database.safe(data[i++])));
      debug('expanded to:', result);

      return result;
    }

    debug('found object bind parameters');

    // Replace keys like $key/@key/:key by their values in the data object.
    const re = Object.keys(data).every(k => /^[@:$]/.test(k)) ?
      new RegExp(`(${Object.keys(data).map(v => v.replace('$', '\\$'))
        .join('|')})\\b`, 'g') :
      new RegExp(`[@:$](${Object.keys(data).join('|')})\\b`, 'g');
    const result = query.replace(re, (a, b) =>
      Database.quote(Database.safe(data[b])));

    debug('expanded to:', result);

    return result;
  }

  runQueries(queries, returnResult, callback, onRow)
  {
    // Add the required PRAGMA commands
    const list = [ `PRAGMA busy_timeout=${this.options.busyTimeout}` ];
    if (this.options.enableForeignKeys)
    {
      list.push('PRAGMA foreign_keys=ON');
    }
    list.push(...queries.map(args => args instanceof Array ?
      Database.expandArgs(...args) : args));

    // Use the correct options, depending on the installed version
    const pars = [ '-json', this.db ];

    const options = { maxBuffer: this.options.outputBufferSize };

    // Create child process
    const child = spawn(this.options.sqlite3Path, pars, options);

    return new Promise((resolve, reject) =>
    {
      // Catch execution errors
      child.on('error', err =>
      {
        const err2 = new Error(`Failed to run sqlite3: ${err.message}`);
        if (callback)
        {
          callback(err2);
        }
        else
        {
          reject(err2);
        }
      });

      // Capture stdout
      let stdout = '';
      if (onRow)
      {
        readRows(child.stdout, onRow, reject);
      }
      else
      {
        child.stdout.on('data', d => stdout += d);
      }

      // Capture stderr
      let stderr = '';
      child.stderr.on('data', d => stderr += d);

      child.on('close', code =>
      {
        debug('exit code:', code);
        debug('query output:', stdout);
        debug('stderr output:', stderr);

        if (code !== 0 || stderr.includes('Error:'))
        {
          const err = new Error(`Failed to run query (code ${code}): ${stderr}`);
          if (callback)
          {
            callback(err);
          }
          else
          {
            reject(err);
          }
          return;
        }

        // No buffered result for run/exec or streamed rows
        if (! returnResult)
        {
          if (callback)
          {
            callback(null);
          }
          else
          {
            resolve();
          }
          return;
        }

        try
        {
          const set = JSON.parse(`[ ${stdout.replace(/}]\r?\n/g, '}],')
            .replace(/,$/, '')} ]`);

          // Remove the first result set. It will contain the output of the
          // PRAGMA busy_timeout=xxxx.
          set.shift();
          const res = set.length === 1 ? set.pop() : set;
          if (callback)
          {
            callback(null, res);
          }
          else
          {
            resolve(res);
          }
        }
        catch (ex)
        {
          const err2 = new Error(`Failed to parse sqlite3 answer: ${ex.message} in ${stdout}`);
          if (callback)
          {
            callback(err2);
          }
          else
          {
            reject(err2);
          }
        }
      });

      // Pass the queries on stdin
      child.stdin.write(list.join(';'));
      child.stdin.write(';');
      child.stdin.end();
    });
  }

  all(...args)
  {
    const callback = typeof args.at(-1) === 'function' ?
      args.pop() : undefined;

    const p = this.runQueries([ [ ...args ] ], true, callback);

    return callback ? this : p;
  }

  get(...args)
  {
    if (typeof args.at(-1) === 'function')
    {
      const callback = args.pop();
      this.runQueries([ [ ...args ] ], true, (err, records) =>
      {
        callback(err, records ? records.pop() : records);
      });
      return this;

    }

    return this.runQueries([ [ ...args ] ], true)
      .then(records => records?.pop());
  }

  run(...args)
  {
    if (typeof args.at(-1) === 'function')
    {
      const callback = args.pop();
      this.runQueries([ [ ...args ] ], false, callback);
      return this;
    }

    return this.runQueries([ [ ...args ] ], false);
  }

  runAll(...args)
  {
    const callback = typeof args.at(-1) === 'function' ?
      args.pop() : undefined;

    const p = this.runQueries(...args, false, callback);

    return callback ? this : p;
  }

  each(...args)
  {
    const complete = typeof args.at(-1) === 'function' && typeof args.at(-2) === 'function' ?
      args.pop() : undefined;
    const callback = typeof args.at(-1) === 'function' ?
      args.pop() : undefined;
    let count = 0;
    const p = this.runQueries([ args ], false, undefined, row =>
    {
      if (callback) { callback(null, row); }
      count++;
    });

    if (! callback) { return p.then(() => count); }

    p.then(() =>
    {
      if (complete) { complete(null, count); }
    }, err =>
    {
      if (complete) { complete(err, count); }
      else { callback(err); }
    });
    return this;
  }

  exec(...args)
  {
    return this.run(...args);
  }

  close(callback)
  {
    debug('fake close');
    if (callback) { callback(null); }

    return Promise.resolve();
  }
}

module.exports = { Database };
