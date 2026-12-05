declare module "*?raw" {
  const text: string;
  export default text;
}

type AppEnv = import("../src/env").Env;

declare namespace Cloudflare {
  interface Env extends AppEnv {}
}
