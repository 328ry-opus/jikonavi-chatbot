import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../widget.js", import.meta.url), "utf8");
const lines = source.split("\n");
const open = lines.indexOf("(function () {");
const close = lines.lastIndexOf("})();");

test("widget.js is one classic script: a single function call and nothing outside it", () => {
  // A classic script cannot hold import/export declarations, so compiling it as one proves there are none.
  assert.doesNotThrow(() => new vm.Script(source, { filename: "widget.js" }));

  assert.notEqual(open, -1);
  assert.equal(lines.indexOf("(function () {", open + 1), -1);
  assert.equal(lines[open + 1], "  'use strict';");
  assert.equal(close, lines.length - 2);
  assert.equal(lines.at(-1), "");

  // Before the function: comments only.
  for (const line of lines.slice(0, open)) assert.match(line, /^(\/\*\*| \*( .*)?| \*\/)$/u);
  // Inside it: every line is indented, so no second top-level statement can hide in the file.
  for (const line of lines.slice(open + 1, close)) assert.match(line, /^(\s.*)?$/u);
});

test("widget.js loads no second script file", () => {
  const body = lines.slice(open, close + 1).join("\n");
  assert.doesNotMatch(body, /\bimport\s*\(/u);
  assert.doesNotMatch(body, /importScripts/u);
  assert.doesNotMatch(body, /createElement\(\s*['"`]script['"`]\s*\)/u);
  assert.doesNotMatch(body, /document\.write/u);
  assert.doesNotMatch(body, /<script/iu);
});

test("the widget finds itself by the widget.js file name to load the scenario next to it", () => {
  assert.match(source, /document\.querySelector\('script\[src\*="widget\.js"\]'\)/u);
  assert.match(source, /scriptSrc\.replace\(\/widget\\\.js\.\*\$\/, ''\)/u);
});

test("the contents list at the top names every section heading, in file order", () => {
  const listed = [...source.matchAll(/^ \* {2,3}(\d+)\. (.+?) {2,}\S/gmu)];
  const headings = [...source.matchAll(/^ {2}\/\/ ── (.+?) ─+$/gmu)].map((m) => m[1]);

  assert.ok(headings.length >= 21);
  assert.equal(new Set(headings).size, headings.length);
  assert.deepEqual(listed.map((m) => Number(m[1])), headings.map((_, i) => i + 1));
  assert.deepEqual(listed.map((m) => m[2]), headings);
  // The list sits in the comment before the function, not in the code.
  assert.ok(listed.every((m) => m.index < source.indexOf("(function () {")));
});
