export { RelayDO } from "./relay/relay-do";
export { SessionsDO } from "./sessions/sessions-do";
export default { fetch: () => new Response("ok") } satisfies ExportedHandler;
