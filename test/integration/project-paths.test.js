const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Path = require("node:path");

describe("reference project containment", () => {
  let View;

  beforeEach(async () => {
    await lumine.packages.activatePackage("find-references");
    View = require("../../lib/references-view");
  });

  function group(t, project, files) {
    t.mock.method(
      lumine.project,
      "getPaths",
      ((value) => () => {
        return value;
      })([project]),
    );
    const view = {
      references: files.map((path) => ({ path })),
      isPathIgnored: () => false,
    };
    View.prototype.filterAndGroupReferences.call(view);
    return [...view.groupedReferences.keys()];
  }

  it("keeps descendants but excludes a sibling sharing the root name", (t) => {
    const root = Path.resolve("project");
    const file = Path.join(root, "src", "main.js");
    assert.deepEqual(group(t, root, [file, Path.join(root + "-other", "main.js")]), [file]);
  });

  it("accepts a Windows language-server path with different drive-letter casing", (t) => {
    if (process.platform !== "win32") return;
    const file = "c:\\projects\\signal\\main.ts";
    assert.deepEqual(group(t, "C:\\projects\\signal", [file]), [file]);
  });

  it("retains case sensitivity on POSIX filesystems", (t) => {
    if (process.platform === "win32") return;
    assert.deepEqual(group(t, "/projects/Signal", ["/projects/signal/main.ts"]), []);
  });
});
