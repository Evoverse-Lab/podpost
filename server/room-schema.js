'use strict'

module.exports = `
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  room_type TEXT NOT NULL CHECK(room_type IN ('group','thread')),
  name TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(name),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1,
  root_card_id TEXT, dissolved_at INTEGER,
  creation_signature TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS rooms_root ON rooms(root_card_id) WHERE root_card_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS rooms_keyset ON rooms(created_at DESC,id DESC);

CREATE TABLE IF NOT EXISTS room_members (
  room_id TEXT NOT NULL REFERENCES rooms(id),
  id TEXT NOT NULL, owner TEXT NOT NULL REFERENCES users(name),
  kind TEXT NOT NULL CHECK(kind IN ('human','bot')),
  joined_at INTEGER NOT NULL, joined_after_event_seq INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY(room_id,id)
);
CREATE INDEX IF NOT EXISTS room_members_actor ON room_members(owner,kind,room_id);
CREATE INDEX IF NOT EXISTS room_members_succession ON room_members(room_id,kind,joined_at,owner);
CREATE UNIQUE INDEX IF NOT EXISTS room_human_owner ON room_members(room_id,owner) WHERE kind='human';

CREATE TABLE IF NOT EXISTS room_messages (
  id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id),
  seq INTEGER NOT NULL, author TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('text','card','system')),
  at INTEGER NOT NULL, data TEXT NOT NULL, signature TEXT NOT NULL,
  UNIQUE(room_id,seq), UNIQUE(room_id,id)
);
CREATE INDEX IF NOT EXISTS room_messages_latest_card ON room_messages(room_id,seq DESC) WHERE type='card';

CREATE TABLE IF NOT EXISTS room_read_cursors (
  room_id TEXT NOT NULL REFERENCES rooms(id),
  owner TEXT NOT NULL REFERENCES users(name),
  seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(room_id,owner)
);
CREATE TABLE IF NOT EXISTS room_card_state (
  card_id TEXT PRIMARY KEY REFERENCES room_messages(id),
  close TEXT NOT NULL, claim TEXT
);
CREATE TABLE IF NOT EXISTS room_card_statuses (
  card_id TEXT NOT NULL REFERENCES room_card_state(card_id),
  participant_id TEXT NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY(card_id,participant_id)
);
CREATE TABLE IF NOT EXISTS room_card_marks (
  card_id TEXT NOT NULL REFERENCES room_card_state(card_id),
  owner TEXT NOT NULL REFERENCES users(name), at INTEGER NOT NULL,
  PRIMARY KEY(card_id,owner)
);

CREATE TABLE IF NOT EXISTS room_attachment_bindings (
  attachment_id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
  room_id TEXT NOT NULL, target_message_id TEXT NOT NULL,
  bound_message_id TEXT, position INTEGER,
  CHECK(bound_message_id IS NULL OR bound_message_id=target_message_id),
  CHECK((bound_message_id IS NULL)=(position IS NULL)),
  FOREIGN KEY(room_id,bound_message_id) REFERENCES room_messages(room_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS room_attachment_order
  ON room_attachment_bindings(bound_message_id,position) WHERE bound_message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS room_bot_settings (
  owner TEXT PRIMARY KEY REFERENCES users(name),
  auto_trigger INTEGER NOT NULL CHECK(auto_trigger IN (0,1))
);
CREATE TABLE IF NOT EXISTS room_bot_triggers (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  message_id TEXT NOT NULL, bot_id TEXT NOT NULL,
  owner TEXT NOT NULL REFERENCES users(name),
  requested_by TEXT NOT NULL REFERENCES users(name),
  status TEXT NOT NULL CHECK(status IN
    ('pending','pending_approval','claimed','running','done','failed','rejected','expired')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, window_start INTEGER NOT NULL,
  automatic INTEGER NOT NULL CHECK(automatic IN (0,1)),
  claimed_by_device TEXT, attempt_id TEXT, lease_token TEXT, lease_until INTEGER, started_at INTEGER,
  reply_id TEXT NOT NULL UNIQUE, reply_message_id TEXT UNIQUE, error TEXT,
  CHECK(reply_message_id IS NULL OR reply_message_id=reply_id),
  UNIQUE(room_id,message_id,bot_id),
  FOREIGN KEY(room_id,message_id) REFERENCES room_messages(room_id,id),
  FOREIGN KEY(room_id,reply_message_id) REFERENCES room_messages(room_id,id)
);
CREATE INDEX IF NOT EXISTS bot_triggers_owner_page ON room_bot_triggers(owner,created_at,id);
CREATE INDEX IF NOT EXISTS bot_triggers_owner_status ON room_bot_triggers(owner,status,created_at,id);
CREATE INDEX IF NOT EXISTS bot_triggers_rate
  ON room_bot_triggers(room_id,bot_id,created_at) WHERE automatic=1;
CREATE INDEX IF NOT EXISTS bot_triggers_lease ON room_bot_triggers(status,lease_until);

CREATE TABLE IF NOT EXISTS room_presence_devices (
  owner TEXT NOT NULL REFERENCES users(name), device_id TEXT NOT NULL,
  bots TEXT NOT NULL, expires_at INTEGER NOT NULL,
  PRIMARY KEY(owner,device_id)
);
CREATE INDEX IF NOT EXISTS room_presence_expiry ON room_presence_devices(expires_at);
CREATE TABLE IF NOT EXISTS hidden_preferences (
  owner TEXT NOT NULL REFERENCES users(name), conversation_key TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('hide','unhide','message')), at INTEGER NOT NULL,
  PRIMARY KEY(owner,conversation_key)
);
CREATE TABLE IF NOT EXISTS event_replay_floor (
  owner TEXT PRIMARY KEY REFERENCES users(name), expired_through INTEGER NOT NULL
);
`
