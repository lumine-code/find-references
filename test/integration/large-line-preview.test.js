const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { TextBuffer, Range } = require("lumine");

describe("bounded reference line previews", () => {
  let buffer;
  afterEach(() => buffer?.destroy());
  it("keeps the match's source offset while reading only a short window of a giant row", (t) => {
    buffer = new TextBuffer({ text: "x".repeat(100000) + "TARGET" + "tail".repeat(1000) });
    const read = t.mock.method(
      buffer,
      "lineForRow",
      ((value) => () => {
        throw typeof value === "string" ? new Error(value) : value;
      })("whole preview row"),
    );
    const preview = require("../../lib/line-preview")(buffer, 0, 100000);
    assert.ok(preview.text.length <= 770);
    assert.equal(
      preview.text.slice(100000 - preview.startColumn, 100006 - preview.startColumn),
      "TARGET",
    );
    assert.equal(preview.prefix, "…");
    assert.equal(preview.suffix, "…");
    assert.equal(read.mock.callCount(), 0);
  });

  it("does not split UTF-16 surrogate pairs at either preview boundary", () => {
    buffer = new TextBuffer({ text: "😀".repeat(3000) });
    const preview = require("../../lib/line-preview")(buffer, 0, 1001);
    assert.equal(preview.text.startsWith("😀"), true);
    assert.equal(preview.text.endsWith("😀"), true);
  });

  function context(sourceBuffer) {
    return {
      activeNavigationIndex: 0,
      indexToReferenceMap: new Map([[0, { range: new Range([0, 0], [0, 1]) }]]),
      activeElement: { matches: () => false, dataset: { filePath: "owned" } },
      bufferCache: new Map([["owned", sourceBuffer]]),
    };
  }

  it("copies the complete line, including text outside the display preview", async (t) => {
    const text = "😀".repeat(2000);
    buffer = new TextBuffer({ text });
    const write = t.mock.method(lumine.clipboard, "write", async () => {});
    await require("../../lib/references-view").prototype.copyActiveLine.call(context(buffer));
    assert.ok(write.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [text])));
  });

  it("rejects an impossible clipboard string before materializing any text", async (t) => {
    const value = {
      length: 600000000,
      canMaterialize: () => false,
      toString: t.mock.fn(
        ((value) => () => {
          throw typeof value === "string" ? new Error(value) : value;
        })("oversized clipboard"),
      ),
    };
    const input = {
      lineLengthForRow: () => value.length,
      rangeForRow: () => [],
      getTextSnapshotInRange: () => value,
    };
    const write = t.mock.method(lumine.clipboard, "write", async () => {});
    const error = t.mock.method(lumine.notifications, "addError", () => {});
    await require("../../lib/references-view").prototype.copyActiveLine.call(context(input));
    assert.equal(value.toString.mock.callCount(), 0);
    assert.equal(write.mock.callCount(), 0);
    assert.ok(error.mock.callCount() > 0);
  });
});
