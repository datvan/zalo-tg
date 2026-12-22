import { acquireBridgeLock } from '../../src/utils/bridgeLock.js';

const dir = process.argv[2];
let announced = false;
while (!await acquireBridgeLock(dir)) {
  if (!announced) { process.send?.('standby'); announced = true; }
  await new Promise(resolve => setTimeout(resolve, 2_000));
}
process.send?.('acquired');
setInterval(() => {}, 60_000);
