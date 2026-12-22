/** Read-only view of environment variables, such as `process.env`. */
export type Env = Readonly<Record<string, string | undefined>>;
