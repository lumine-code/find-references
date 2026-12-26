const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "../..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(root, rel));

// Guards for the pulsar-find-references -> find-references rebrand and the
// TypeScript/Less -> plain CommonJS/CSS modernization. The command prefix,
// config namespace, and package name all move to `find-references`; the custom
// canvas scrollbar overlay is dropped in favor of the package's own
// `marker.layer` provider, fed through the `find-references.markers` facade.
describe("find-references package assets", () => {
  it("ships plain CommonJS with no build step or TypeScript leftovers", () => {
    assert.equal(exists("lib/main.js"), true);
    assert.equal(exists("tsconfig.json"), false);
    assert.equal(exists("dist"), false);
    assert.equal(exists("typings"), false);
    assert.equal(
      fs.readdirSync(path.join(root, "lib")).every((file) => /\.jsx?$/.test(file)),
      true,
    );
  });

  it("drops the canvas scrollbar overlay in favor of the marker layer", () => {
    assert.equal(exists("lib/elements"), false);
    assert.equal(exists("lib/scroll-gutter.js"), false);
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.configSchema.scrollbarDecoration, undefined);
    for (const file of fs.readdirSync(path.join(root, "lib"))) {
      const src = read(path.join("lib", file));
      assert.ok(!src.includes("scroll-gutter"));
      assert.ok(!src.includes("ScrollGutter"));
    }
  });

  it("ships a CSS stylesheet built on custom properties, not Less", () => {
    assert.equal(exists("styles/find-references.css"), true);
    assert.equal(exists("styles/marker-references.css"), true);
    assert.equal(exists("styles/find-references.less"), false);
    assert.equal(exists("styles/pulsar-find-references.less"), false);
    const css = read("styles/find-references.css");
    assert.ok(css.includes(".find-references-pane"));
    assert.ok(css.includes(".find-references-reference"));
    assert.ok(css.includes("var(--"));
    assert.ok(!css.includes("pulsar"));
    assert.ok(!css.includes("@import"));
    assert.doesNotMatch(css, /\bfade\(|\bcontrast\(|\blighten\(|\bdarken\(|@[a-z-]+:/);
  });

  it("is named `find-references` and swaps the legacy dependencies for scoped ones", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.name, "find-references");
    assert.equal(pkg.author, "lumine-code");
    assert.equal(pkg.repository, "https://github.com/lumine-code/find-references");
    assert.equal(pkg.bugs.url, "https://github.com/lumine-code/find-references/issues");
    assert.equal(pkg.main, "./lib/main");
    assert.notEqual(pkg.dependencies["@lumine-code/etch"], undefined);
    assert.equal(pkg.dependencies.picomatch, undefined);
    assert.equal(pkg.dependencies.minimatch, undefined);
    assert.equal(pkg.dependencies.etch, undefined);
    assert.equal(pkg.dependencies["fs-plus"], undefined);
    assert.equal(pkg.dependencies["atom-utils-plus"], undefined);
    assert.equal(pkg.dependencies.classnames, undefined);
    assert.equal(pkg.devDependencies.typescript, undefined);
  });

  it("consumes find-references.provider and provides the markers and layer services", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(
      pkg.consumedServices["find-references.provider"].versions["^1.0.0"],
      "consumeFindReferences",
    );
    assert.equal(
      pkg.providedServices["find-references.markers"].versions["1.0.0"],
      "provideFindReferencesMarkers",
    );
    assert.equal(pkg.providedServices["marker.layer"].versions["1.0.0"], "provideMarkerLayer");
    // The experimental upstream show-references service is dropped.
    assert.equal(pkg.providedServices["show-references"], undefined);
  });

  it("defines the config schema under the find-references namespace without order keys", () => {
    const pkg = JSON.parse(read("package.json"));
    const schema = pkg.configSchema;
    assert.deepEqual(Object.keys(schema).sort(), [
      "autoHighlight",
      "delay",
      "ignoreThreshold",
      "marker",
      "skipCurrentReference",
      "splitDirection",
    ]);
    const checkEntry = (entry) => {
      assert.equal(entry.order, undefined);
      assert.notEqual(entry.title, undefined);
      assert.notEqual(entry.description, undefined);
      assert.notEqual(entry.type, undefined);
      if (entry.type === "object") {
        for (const nested of Object.values(entry.properties)) checkEntry(nested);
      } else {
        // `default` must be the last key of every leaf entry.
        const keys = Object.keys(entry);
        assert.equal(keys[keys.length - 1], "default");
      }
    };
    for (const entry of Object.values(schema)) checkEntry(entry);
  });

  it("keeps the README description in sync with package.json", () => {
    const pkg = JSON.parse(read("package.json"));
    const lines = read("README.md").split(/\r?\n/);
    assert.equal(lines[0], "# find-references");
    const sentence = lines.find((line, index) => index > 0 && line.trim().length > 0);
    assert.equal(sentence, pkg.description);
  });

  it("has no leftover pulsar / atom-ide / dropped-dependency references in lib", () => {
    for (const file of fs.readdirSync(path.join(root, "lib"))) {
      if (!/\.jsx?$/.test(file)) continue;
      const src = read(path.join("lib", file));
      assert.ok(!src.toLowerCase().includes("pulsar"));
      assert.ok(!src.includes("atom-ide"));
      assert.ok(!src.includes("atom-utils"));
      assert.ok(!src.includes("classnames"));
      assert.ok(!src.includes("fs-plus"));
      assert.ok(!src.includes('require("etch")'));
    }
  });
});
