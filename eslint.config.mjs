/**
 * 只开 no-undef：抓"用了没声明/没导入的标识符"。
 * 这一类比语法错误更隐蔽——node --check 过、import 也能过，只在执行到那行时才炸，
 * 而多数调用点在 try/catch 里，炸了也只是静默降级（已出现过四次）。
 */
export default [
  {
    /* 这些文件是构建期前端片段：由 scripts/build-client.mjs 拼进同一装配作用域，
       共享 React/h/api 等装配期标识符，不是可独立导入的 ESM 模块。独立语义由
       build-client-source.mjs --check、build-client.mjs --check 和回归测试承担。 */
    ignores: ["lib/redteam/client/**/*.js"],
  },
  {
    files: ["lib/**/*.{js,mjs}", "install.mjs", "bin/**/*.js", "scripts/**/*.mjs", "test/**/*.mjs"],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: "module",
      globals: {
        // Node 全局
        process: "readonly", console: "readonly", Buffer: "readonly", URL: "readonly",
        URLSearchParams: "readonly", setTimeout: "readonly", clearTimeout: "readonly",
        setInterval: "readonly", clearInterval: "readonly", setImmediate: "readonly",
        queueMicrotask: "readonly", TextEncoder: "readonly", TextDecoder: "readonly",
        AbortController: "readonly", AbortSignal: "readonly", structuredClone: "readonly",
        globalThis: "readonly", fetch: "readonly", performance: "readonly",
        // 浏览器 bundle（lib/redteam/client.js 会在页面里跑）
        window: "readonly", document: "readonly", navigator: "readonly",
        Blob: "readonly", WebSocket: "readonly", File: "readonly", FormData: "readonly",
        localStorage: "readonly", location: "readonly", requestAnimationFrame: "readonly",
        // 测试里用到的
        describe: "readonly", it: "readonly", expect: "readonly",
      },
    },
    rules: { "no-undef": "error" },
  },
];
