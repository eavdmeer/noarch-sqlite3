/* global jest, it, expect */
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const cp = require('node:child_process');
const { Database } = require('./');

jest.mock('node:child_process', () => ({
  spawn: jest.fn(),
  execFileSync: () => '3.42.0 2023-05-16 12:36:15 abcd'
}));

function setup()
{
  const db = new Database(':memory:');
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  cp.spawn.mockReturnValueOnce(child);

  function finish(code = 0)
  {
    child.stdout.end();
    child.stderr.end();
    child.stdout.once('end', () => child.emit('close', code));
  }

  return { db, child, finish };
}

it('delivers rows before close, preserving order and split UTF-8', async () =>
{
  const { db, child, finish } = setup();
  const row = jest.fn();
  const done = new Promise((resolve, reject) =>
  {
    expect(db.each('SELECT ? AS value', 1, row, (err, count) =>
      err ? reject(err) : resolve(count))).toBe(db);
  });
  expect(child.stdin.read().toString()).toContain('SELECT 1 AS value');
  child.stdout.write('[{"timeout":30000}]\r\n[{"value":1},\r\n');
  expect(row).toHaveBeenCalledTimes(1);
  expect(row).toHaveBeenCalledWith(null, { value: 1 });

  const value = '中文 😀 \n "}, ]';
  const bytes = Buffer.from(JSON.stringify({ value }) + ']');
  for (const byte of bytes)
  {
    child.stdout.write(Buffer.from([ byte ]));
  }
  finish();
  await expect(done).resolves.toBe(2);
  expect(row).toHaveBeenLastCalledWith(null, { value });
});

it('skips the busy timeout and counts empty results as zero', async () =>
{
  const { db, child, finish } = setup();
  const row = jest.fn();
  const done = new Promise(resolve =>
    db.each('SELECT 1 WHERE 0', row, (...args) => resolve(args)));
  child.stdout.write('[{"timeout":30000}]\n');
  finish();
  await expect(done).resolves.toEqual([ null, 0 ]);
  expect(row).not.toHaveBeenCalled();
});

it('reports a late query error with the number of rows already delivered', async () =>
{
  const { db, child, finish } = setup();
  const done = new Promise(resolve =>
    db.each('SELECT 1; SELECT missing', jest.fn(), (...args) => resolve(args)));
  child.stdout.write('[{"timeout":30000}]\n[{"1":1}]\n');
  child.stderr.write('no such column: missing');
  finish(1);
  const [ err, count ] = await done;
  expect(err.message).toMatch(/no such column/);
  expect(count).toBe(1);
});

it('rejects malformed output in promise mode', async () =>
{
  const { db, child, finish } = setup();
  const done = db.each('SELECT ?', [ 1 ]);
  child.stdout.write('[{"timeout":30000}]\n[{"broken":}]\n');
  finish();
  await expect(done).rejects.toThrow(/Failed to parse/);
});

it('counts rows across statements without a callback', async () =>
{
  const { db, child, finish } = setup();
  const done = db.each('SELECT 1; SELECT 2 UNION ALL SELECT 3');
  child.stdout.write('[{"timeout":30000}]\n[{"1":1}]\n[{"2":2},{"2":3}]\n');
  finish();
  await expect(done).resolves.toBe(3);
});

it('reports truncated output to a lone row callback', async () =>
{
  const { db, child, finish } = setup();
  const done = new Promise(resolve => db.each('SELECT 1', err =>
  {
    if (err) { resolve(err); }
  }));
  child.stdout.write('[{"timeout":30000}]\n[{"1":1},\n');
  finish();
  await expect(done).resolves.toBeInstanceOf(Error);
});

it('also accepts CRLF between buffered result sets', async () =>
{
  const { db, child, finish } = setup();
  const done = db.all('SELECT 1');
  child.stdout.write('[{"timeout":30000}]\r\n[{"1":1}]\r\n');
  finish();
  await expect(done).resolves.toEqual([ { 1: 1 } ]);
});
