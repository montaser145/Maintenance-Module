// Stand-in for the "server-only" package under Vitest. The real one throws
// when a server module is pulled into a browser bundle; tests run in neither.
export {};
