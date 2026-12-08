const URL_TAIL = /(https?:\/\/[^\s?#"'<>]+)[?#][^\s"'<>]*/gi;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const TOKEN = /[A-Za-z0-9_.-]{32,}/g;

export function scrubText(text) {
  return text.replace(URL_TAIL, "$1").replace(EMAIL, "[email]").replace(TOKEN, "[token]");
}

const baseName = (path) => path.slice(path.lastIndexOf("/") + 1);

export function beforeSend(event) {
  if (event.request) {
    let url;
    try {
      const parsed = new URL(event.request.url);
      url = parsed.origin + parsed.pathname;
    } catch {
      url = undefined;
    }
    event.request = { method: event.request.method, url };
  }
  delete event.user;
  delete event.breadcrumbs;
  delete event.extra;
  if (event.contexts) delete event.contexts.culture;
  if (event.message) event.message = scrubText(event.message);
  for (const exception of event.exception?.values ?? []) {
    if (exception.value) exception.value = scrubText(exception.value);
    for (const frame of exception.stacktrace?.frames ?? []) {
      if (frame.filename) frame.filename = baseName(frame.filename);
      if (frame.abs_path) frame.abs_path = baseName(frame.abs_path);
    }
  }
  return event;
}

export const dataCollection = Object.freeze({
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
});

export function sentryOptions(worker) {
  return (env) => ({
    dsn: env.SENTRY_DSN || undefined,
    environment: env.SENTRY_ENVIRONMENT || "production",
    tracesSampleRate: 0,
    dataCollection,
    initialScope: { tags: { worker } },
    beforeSend,
    beforeBreadcrumb: () => null,
  });
}
