// highlight.js' own declarations add the DOM lib to every program that sees them, so the
// one runtime import lives in highlight-js.js and is typed here as narrowly as it is used.
declare const hljs: {
  getLanguage(name: string): unknown;
  highlight(
    code: string,
    options: { language: string; ignoreIllegals: boolean },
  ): { value: string; _top?: unknown };
};
export default hljs;
