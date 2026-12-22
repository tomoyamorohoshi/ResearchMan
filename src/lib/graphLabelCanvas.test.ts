import assert from "node:assert/strict";
import { test } from "node:test";
import { drawLabelCanvas } from "./graphSprites";

// アトラス転送元のラベルがGPU canvasだと、転送のたびにGPUからの読み戻しが起きて描画が止まる
test("drawLabelCanvasはアトラス用(cpu)のときだけCPU側のcanvasを作る", () => {
  const options: unknown[] = [];
  const ctx = { measureText: (s: string) => ({ width: s.length * 10 }), fillText() {} };
  const g = globalThis as { document?: unknown };
  const previous = g.document;
  g.document = {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: (_type: string, o?: unknown) => (options.push(o), ctx),
    }),
  };
  try {
    drawLabelCanvas("abc");
    options.length = 0; // 寸法測定用canvasの分を除く
    drawLabelCanvas("abc");
    drawLabelCanvas("abc", { cpu: true });
    assert.deepEqual(options, [undefined, { willReadFrequently: true }]);
  } finally {
    g.document = previous;
  }
});
