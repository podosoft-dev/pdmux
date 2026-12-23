/** Every route the notes plugin serves. `notes.http.spec.ts` keeps this list and the plugin equal. */
export const NOTES_HTTP_ROUTES = [
  "GET /notes",
  "POST /notes",
  "POST /notes/read",
  "POST /notes/ack",
  "POST /notes/nudge",
  "PUT /notes/accepting",
  "GET /notes/session",
  "GET /notes/exchanges",
  "GET /notes/history",
] as const;

export const NOTES_DOCUMENTED_HTTP_ROUTES: readonly string[] = NOTES_HTTP_ROUTES;
