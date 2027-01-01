const { it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

it("matches the opaque reference pane color without doubling translucent backgrounds", (t) => {
  const styles = lumine.themes.requireStylesheet(
    path.join(__dirname, "../..", "styles", "find-references.css"),
  );
  t.after(() => styles.dispose());
  const panel = document.createElement("div");
  panel.className = "find-references-pane";
  const port = document.createElement("div");
  port.className = "results-view";
  panel.append(port);
  globalThis.attachToDOM(panel);
  const property = "--pane-item-background-color";
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  for (const [color, expected] of [
    ["#f3f5f7", [243, 245, 247, 255]],
    ["rgb(21 22 23)", [21, 22, 23, 255]],
    ["rgb(20 30 40 / 70%)", [0, 0, 0, 0]],
    ["transparent", [0, 0, 0, 0]],
  ]) {
    panel.style.setProperty(property, color);
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = getComputedStyle(port).backgroundColor;
    context.fillRect(0, 0, 1, 1);
    assert.deepEqual([...context.getImageData(0, 0, 1, 1).data], expected, color);
  }
});
