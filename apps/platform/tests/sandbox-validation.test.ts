import assert from "node:assert/strict";
import { test } from "node:test";
import { newQuickJSWASMModuleFromVariant, type QuickJSWASMModule } from "quickjs-emscripten-core";
import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
import { validateSandboxCode } from "../lib/sandbox-core";
import { SandboxPool } from "../deploy/sandbox-pool";

const QuickJS = await newQuickJSWASMModuleFromVariant(RELEASE_SYNC);

test("publish validation accepts compact module syntax, aliases, import.meta and default exports", () => {
  const sources = [
    "export function handler(){return 2}",
    "export function handler(){return 3}",
    "export function handler(){return 4}",
    "export const handler=async(event)=>event",
    "function process(event){return event}export{process as handler}",
    "export function handler(){return import.meta}",
    "export default {value:1};export function handler(){return 1}",
    "export default function(){return 1};export function handler(){return 2}",
    "export default class {};export const handler=()=>1",
    "#!/usr/bin/env node\nexport function handler(){return 2}",
    "#!/usr/bin/env node\r\nfunction process(e){return e};export{process as handler}",
  ];
  for (const source of sources) {
    const result = validateSandboxCode(QuickJS, source);
    assert.equal(result.valid, true, source + ": " + JSON.stringify(result.error));
  }
});

test("validation never reaches user throws, loops, class initializers or unresolved top-level await", () => {
  const sources = [
    'throw new Error("must not execute");export function handler(){return 1}',
    "while(true){}export function handler(){return 1}",
    "await new Promise(()=>{});export function handler(){return 1}",
    'await Promise.reject(new Error("must not execute"));export function handler(){return 1}',
    "while(true){}await 1;export function handler(){return 1}",
    "for await(const value of {}){}export function handler(){return 1}",
    'export default class {static{throw new Error("must not execute")}};export function handler(){return 1}',
    'class SideEffect extends (()=>{throw new Error("must not execute")})(){};export function handler(){return 1}',
    "export function then(){while(true){}};await new Promise(()=>{});export function handler(){return import.meta}",
    "#!/usr/bin/env node\nawait new Promise(()=>{});export function handler(){return 1}",
  ];
  for (const source of sources) {
    const result = validateSandboxCode(QuickJS, source);
    assert.equal(result.valid, true, source + ": " + JSON.stringify(result.error));
  }
});

/** Fault injection uses actual VM handles and normal disposal, not fake values. */
function replaceEvaluation(rewrite: (sentinel: string) => string): QuickJSWASMModule {
  const wrapped = Object.create(QuickJS) as QuickJSWASMModule;
  wrapped.newRuntime = options => {
    const runtime = QuickJS.newRuntime(options);
    const createContext = runtime.newContext.bind(runtime);
    runtime.newContext = options => {
      const vm = createContext(options);
      const evaluate = vm.evalCode.bind(vm);
      vm.evalCode = source => {
        const end = source.indexOf(";\n");
        assert.ok(source.startsWith("throw ") && end > 6);
        const sentinel: unknown = JSON.parse(source.slice(6, end));
        assert.equal(typeof sentinel, "string");
        return evaluate(rewrite(sentinel as string), "validation-fault.js", { type: "global" });
      };
      return vm;
    };
    return runtime;
  };
  return wrapped;
}

test("validation fails closed unless the VM throws the exact primitive sentinel", () => {
  for (const rewrite of [
    (sentinel: string) => "throw new Error(" + JSON.stringify(sentinel) + ")",
    (sentinel: string) => "throw " + JSON.stringify(sentinel + "-different"),
    () => "42",
    () => "new Promise(()=>{})",
  ]) {
    const result = validateSandboxCode(replaceEvaluation(rewrite), "export function handler(){return 2}");
    assert.equal(result.valid, false);
    assert.ok(result.error);
  }
  assert.equal(validateSandboxCode(QuickJS, "export function handler(){return 2}").valid, true);
});

test("validation checks its final deadline even when the expected sentinel was observed", t => {
  const initial = Date.now();
  let current = initial;
  t.mock.method(Date, "now", () => current);
  const delayed = replaceEvaluation(sentinel => {
    current += 6000;
    return "throw " + JSON.stringify(sentinel);
  });
  const result = validateSandboxCode(delayed, "export function handler(){return 2}");
  assert.equal(result.valid, false);
  assert.equal(result.error?.code, "EXECUTION_TIMEOUT");
});

test("Node publish validation preserves async module safety and structural rejections", async () => {
  const pool = new SandboxPool(1);
  try {
    for (const source of [
      "export function handler(){return 2}",
      "#!/usr/bin/env node\nawait new Promise(()=>{});export function handler(){return import.meta}",
      "export function then(){while(true){}};await Promise.reject(1);export default class {};export function handler(){return 3}",
    ]) {
      const result = await pool.validate(source);
      assert.equal(result.valid, true, source + ": " + JSON.stringify(result.error));
    }
    for (const [source, code] of [
      ["export function handler( {", "SYNTAX_ERROR"],
      ["export const handler=42", "HANDLER_MISSING"],
      ['export function handler(){return import("private-module")}', "IMPORTS_DISABLED"],
      ['export {handler} from "private-module"', "IMPORTS_DISABLED"],
    ]) {
      const result = await pool.validate(source);
      assert.equal(result.valid, false, source);
      assert.equal(result.error?.code, code, source);
    }
  } finally { await pool.shutdown(); }
});
