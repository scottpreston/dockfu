CREATE TABLE admin_user (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  username      TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE api_keys (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL UNIQUE,
  prefix       TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  scope        TEXT NOT NULL CHECK (scope IN ('read', 'write')),
  created_at   TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at   TEXT
);

CREATE TABLE registries (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL UNIQUE,
  server       TEXT NOT NULL UNIQUE,
  username     TEXT NOT NULL,
  password_enc TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

CREATE TABLE apps (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  name              TEXT NOT NULL UNIQUE,
  current_revision  INTEGER NOT NULL,
  deployed_revision INTEGER,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE app_revisions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id     INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  revision   INTEGER NOT NULL,
  spec       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  UNIQUE (app_id, revision)
);

CREATE TABLE stacks (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  name              TEXT NOT NULL UNIQUE,
  current_revision  INTEGER NOT NULL,
  deployed_revision INTEGER,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE stack_revisions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  stack_id   INTEGER NOT NULL REFERENCES stacks(id) ON DELETE CASCADE,
  revision   INTEGER NOT NULL,
  compose    TEXT NOT NULL,
  env_enc    TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  UNIQUE (stack_id, revision)
);

CREATE TABLE deployments (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  target_type  TEXT NOT NULL CHECK (target_type IN ('app', 'stack')),
  target_name  TEXT NOT NULL,
  action       TEXT NOT NULL,
  revision     INTEGER,
  image_ref    TEXT,
  status       TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  triggered_by TEXT NOT NULL,
  error        TEXT,
  created_at   TEXT NOT NULL,
  started_at   TEXT,
  finished_at  TEXT
);
CREATE INDEX deployments_target ON deployments (target_type, target_name, id);

CREATE TABLE deployment_logs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  deployment_id INTEGER NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
  ts            TEXT NOT NULL,
  line          TEXT NOT NULL
);
CREATE INDEX deployment_logs_deployment ON deployment_logs (deployment_id, id);
