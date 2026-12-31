// The task model behind api.ui.tasks: shares, stages, the time left, taking over, cancelling.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTaskBoard, duration, roughDuration } from '../../public/src/task-model.js';

function clocked(options = {}) {
  let at = 1000;
  const heard = [];
  const board = createTaskBoard({ now: () => at, onChange: (task, what) => heard.push(`${what} ${task.id}`), ...options });
  return { board, heard, pass: (seconds) => { at += seconds * 1000; }, one: () => board.list()[0] };
}

test('without a total there is no share and no time left', () => {
  const { board, pass, one } = clocked();
  const task = board.start({ id: 'a', title: 'Reading' });
  pass(20);
  task.update({ detail: 'still at it' });
  assert.deepEqual([one().fraction, one().known, one().etaS, one().elapsedS, one().detail, one().source], [null, false, null, 20, 'still at it', 'viewer']);
});

test('weighted stages make one share; a stage that reports nothing keeps what is behind it', () => {
  const { board, one } = clocked();
  const task = board.start({ id: 'a', title: 'Import', stages: [{ id: 'read', label: 'Read', weight: 1 }, { id: 'build', label: 'Build', weight: 3 }] }, 'plug');
  assert.equal(one().source, 'plug');
  task.update({ done: 50, total: 100 });
  assert.equal(one().fraction, 0.125);
  task.update({ stage: 'build' });
  assert.deepEqual([one().fraction, one().known, one().stageNumber, one().stageLabel, one().done], [0.25, false, 2, 'Build', null]);
  task.update({ fraction: 0.5 });
  assert.equal(one().fraction, 0.625);
});

test('stages without weights show their number, not a made-up share of the whole', () => {
  const { board, one } = clocked();
  board.start({ id: 'a', title: 'x', stages: [{ id: 'one' }, { id: 'two' }] }).update({ stage: 'two', done: 1, total: 4 });
  assert.deepEqual([one().fraction, one().stageFraction, one().stageNumber, one().stageCount], [null, 0.25, 2, 2]);
});

test('the time left comes from a steady speed only', () => {
  const { board, pass, one } = clocked();
  const task = board.start({ id: 'a', title: 'x' });
  for (let step = 1; step <= 2; step += 1) { pass(1); task.update({ done: step, total: 20 }); }
  assert.equal(one().etaS, null, 'too early');
  for (let step = 3; step <= 10; step += 1) { pass(1); task.update({ done: step, total: 20 }); }
  assert.ok(Math.abs(one().etaS - 10) < 0.5, `10 s left, said ${one().etaS}`);
  for (let step = 0; step < 6; step += 1) { pass(1); task.update({ done: 10 + (step + 1) * 0.1, total: 20 }); }
  assert.equal(one().etaS, null, 'a tenth of the former speed: not told');
  pass(30);
  assert.equal(one().etaS, null, 'standing still');
});

test('the stages to come count by weight, unless the weights have proved wrong', () => {
  const run = (firstStageS) => {
    const { board, pass, one } = clocked();
    const task = board.start({ id: 'a', title: 'x', stages: [{ id: 'a', weight: 1 }, { id: 'b', weight: 1 }, { id: 'c', weight: 2 }] });
    pass(firstStageS); task.update({ stage: 'b' });
    for (let step = 1; step <= 5; step += 1) { pass(1); task.update({ done: step, total: 10 }); }
    return { task, one, pass };
  };
  assert.ok(Math.abs(run(10).one().etaS - 25) < 0.5);
  const wrong = run(60);
  assert.equal(wrong.one().etaS, null);
  wrong.task.update({ stage: 'c' });
  for (let step = 1; step <= 5; step += 1) { wrong.pass(1); wrong.task.update({ done: step, total: 10 }); }
  assert.ok(Math.abs(wrong.one().etaS - 5) < 0.5, 'the last stage needs its own speed only');
});

test("a caller's own figure shows once it holds, counts down, and hides while it jumps", () => {
  const { board, pass, one } = clocked();
  const task = board.start({ id: 'a', title: 'x' });
  const say = (etaS) => { pass(1); task.update({ etaS }); return one().etaS; };
  assert.deepEqual([say(20), say(19)], [null, null], 'not on the first word');
  assert.equal(say(18), 18);
  pass(0.5); assert.equal(one().etaS, 17.5);
  assert.equal(say(16), 16, 'a small correction');
  assert.equal(say(60), null, 'now it says a minute');
  for (let step = 0; step < 6; step += 1) say(59 - step);
  assert.equal(say(53), 53, 'and has kept to it');
  // An estimate that shrinks with every report never settles: 5 min, 4 min, 3 min, …
  const shaky = board.start({ id: 'b', title: 'y' });
  for (let step = 0; step < 8; step += 1) { pass(2); shaky.update({ etaS: 300 / (step + 1) }); assert.equal(board.list()[1].etaS, null, `report ${step}`); }
  pass(100); assert.equal(one().etaS, null, 'overdue');
  task.update({ etaS: null, done: 1, total: 2 });
  assert.equal(one().etaS, null, 'withheld');
});

test('the same id takes over; the former handle has no effect any more', () => {
  const { board, one } = clocked();
  const first = board.start({ id: 'a', title: 'first' });
  const second = board.start({ id: 'a', title: 'second', elapsedS: 30 });
  first.update({ detail: 'late' }); first.fail('late');
  assert.deepEqual([board.list().length, one().title, one().detail, one().state, one().elapsedS, first.active, second.active], [1, 'second', '', 'running', 30, false, true]);
  board.start({ id: 'a', title: 'other' }, 'plug');
  assert.equal(board.list().length, 2, 'ids belong to their plugin');
  board.dropSource('plug');
  assert.equal(board.list().length, 1);
});

test('cancel waits for the callback, and an error of the stopped work is not a failure', async () => {
  const { board, one } = clocked();
  let release;
  const task = board.start({ id: 'a', title: 'x', cancel: () => new Promise((resolve) => { release = resolve; }) });
  assert.equal(one().cancellable, true);
  const cancelling = board.cancel('viewer/a');
  assert.equal(one().state, 'cancelling');
  task.fail('The operation was aborted');
  assert.equal(one().state, 'cancelled');
  release(); await cancelling;
  board.start({ id: 'b', title: 'y', cancel() {} });
  await board.cancel('viewer/b');
  assert.equal(board.list()[1].state, 'cancelled');
  const controller = new AbortController();
  board.start({ id: 'c', title: 'z', signal: controller.signal });
  controller.abort();
  assert.equal(board.list()[2].state, 'cancelled');
});

test('what the last run took is remembered by kind, for finished runs only', () => {
  let kept = {};
  const { board, pass } = clocked({ durations: { get: () => kept, set: (value) => { kept = value; } } });
  const first = board.start({ id: 'a', kind: 'export', title: 'x' }); pass(31); first.done();
  const second = board.start({ id: 'b', kind: 'export', title: 'x' });
  assert.equal(board.list()[1].lastS, 31);
  pass(5); second.fail('no');
  assert.deepEqual(kept, { 'viewer/export': { t: 31 } });
});

test('an earlier run of the same kind weighs the stages and tells the time of silent ones', () => {
  let kept = {};
  const { board, pass, one } = clocked({ durations: { get: () => kept, set: (value) => { kept = value; } } });
  const stages = [{ id: 'start', label: 'Start' }, { id: 'read', label: 'Read' }, { id: 'write', label: 'Write' }];
  const first = board.start({ id: 'x', kind: 'x:cold', title: 'x', stages });
  pass(20); first.update({ stage: 'read' }); pass(5); first.update({ stage: 'write' }); pass(15); first.done();
  assert.deepEqual(kept['viewer/x:cold'], { t: 40, s: { start: 20, read: 5, write: 15 } });
  const second = board.start({ id: 'x', kind: 'x:cold', title: 'x', stages });
  pass(8);
  assert.deepEqual([one().etaS, one().fraction, one().known], [32, 0, false]);
  second.update({ stage: 'read' });
  assert.equal(one().fraction, 0.5);
  pass(6);
  assert.equal(one().etaS, null, 'longer than last time: not the same after all');
  second.update({ kind: 'x:warm', stages: stages.slice(1) });
  assert.deepEqual([one().lastS, one().fraction, one().stageCount], [null, null, 2]);
  second.cancelled();
  board.start({ id: 'y', title: 'y' }).done();
  assert.equal(board.start({ id: 'x:cold', title: 'x' }) && board.list().at(-1).etaS, null, 'without `kind` nothing is concluded from the last run');
});

test('durations read well', () => {
  assert.deepEqual([0.4, 59.6, 80, 3900].map(duration), ['0 s', '1 min', '1 min 20 s', '1 h 5 min']);
  assert.deepEqual([0.2, 7.4, 13, 41, 154].map(roughDuration), ['1 s', '7 s', '15 s', '40 s', '2 min 30 s']);
});
