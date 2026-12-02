// Vite asset imports, for code type-checked with the WebWorker lib (which
// can't load vite/client: it needs the DOM lib).
declare module '*?url' {
  const src: string;
  export default src;
}
