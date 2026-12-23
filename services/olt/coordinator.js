'use strict';

// One lane per tenant/device in this Node process. A cancelled operation
// retains the lane until its transport has actually unwound.
const lanes = new Map();
const failure = (message, statusCode) => Object.assign(new Error(message), { statusCode });

function run(device, { readKey, timeoutMs = 15000 }, work) {
  const tenant = Number(device.tenantId ?? device.tenant_id);
  const id = Number(device.id);
  if (![tenant,id].every(n => Number.isSafeInteger(n) && n > 0)) {
    return Promise.reject(failure('Invalid OLT identity', 403));
  }
  const key = tenant + ':' + id;
  let lane = lanes.get(key);
  if (!lane) {
    lane = { reads: new Map(), queue: [], busy: false };
    lanes.set(key, lane);
  }
  if (readKey && lane.reads.has(readKey)) return lane.reads.get(readKey);
  if (lane.queue.length >= 8) return Promise.reject(failure('OLT queue full', 429));

  let resolve, reject;
  const promise = new Promise((yes,no) => { resolve = yes; reject = no; });
  const controller = new AbortController();
  const forget = () => {
    if (readKey && lane.reads.get(readKey) === promise) lane.reads.delete(readKey);
  };
  const job = async () => {
    try {
      resolve(await work(controller.signal));
    } catch (error) {
      controller.abort(error);
      reject(error);
    } finally {
      clearTimeout(timer);
      forget();
      lane.busy = false;
      advance();
    }
  };
  function advance() {
    if (lane.busy) return;
    const next = lane.queue.shift();
    if (!next) return lanes.delete(key);
    lane.busy = true;
    void next();
  }
  const timer = setTimeout(() => {
    const index = lane.queue.indexOf(job);
    if (index >= 0) lane.queue.splice(index, 1);
    const error = failure(index < 0 && !readKey
      ? 'OLT action timed out; outcome unknown. Verify before repeating.'
      : 'OLT read or queue timed out.', 504);
    forget();
    controller.abort(error);
    reject(error);
  }, timeoutMs);
  if (readKey) lane.reads.set(readKey, promise);
  lane.queue.push(job);
  advance();
  return promise;
}

module.exports = { run };
