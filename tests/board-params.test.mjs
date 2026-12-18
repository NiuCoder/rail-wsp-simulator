import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulationServer } from '../server/index.mjs';
import { DEFAULT_BOARD_PARAMS } from '../scripts/mock-board.mjs';

test('software board parameters can be tuned live and are validated', async () => {
  const app = createSimulationServer();
  await app.listen({ port: 0 });
  try {
    assert.equal(app.state().boardParams.slipRelease, DEFAULT_BOARD_PARAMS.slipRelease);
    const after = await app.command({ type: 'configureBoard', params: { slipRelease: 0.2, applyRate: 20000 } });
    assert.equal(after.boardParams.slipRelease, 0.2);
    assert.equal(after.boardParams.applyRate, 20000);
    assert.equal(after.boardParams.refDecel, DEFAULT_BOARD_PARAMS.refDecel);
    await assert.rejects(() => app.command({ type: 'configureBoard', params: { slipRelease: 5 } }), /slipRelease/);
    await assert.rejects(() => app.command({ type: 'configureBoard', params: { unknown: 1 } }), /未知算法参数/);
    await assert.rejects(() => app.command({ type: 'configureBoard', params: null }), /算法参数/);
  } finally {
    await app.close();
  }
});
