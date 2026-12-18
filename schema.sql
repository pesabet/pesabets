CREATE TABLE users (
  id BIGSERIAL PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  balance BIGINT NOT NULL DEFAULT 0 CHECK (balance >= 0),   -- cents
  kyc_status TEXT NOT NULL DEFAULT 'none',                  -- none | pending | verified
  self_excluded_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE rounds (
  id BIGSERIAL PRIMARY KEY,
  server_seed TEXT NOT NULL,          -- never exposed until the round has crashed
  server_seed_hash TEXT NOT NULL,
  client_seed TEXT NOT NULL,
  crash_point NUMERIC(10,2),
  status TEXT NOT NULL DEFAULT 'betting',   -- betting | flying | crashed | void
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ
);

CREATE TABLE bets (
  id BIGSERIAL PRIMARY KEY,
  round_id BIGINT NOT NULL REFERENCES rounds(id),
  user_id BIGINT NOT NULL REFERENCES users(id),
  amount BIGINT NOT NULL CHECK (amount > 0),
  status TEXT NOT NULL DEFAULT 'active',    -- active | won | lost | refunded
  cashout_multiplier NUMERIC(10,2),
  payout BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (round_id, user_id)
);

-- Append-only record of every balance change
CREATE TABLE ledger (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  type TEXT NOT NULL,                 -- demo_credit | bet | win | refund | deposit | withdrawal
  amount BIGINT NOT NULL,             -- signed cents
  balance_after BIGINT NOT NULL,
  round_id BIGINT REFERENCES rounds(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ledger_user_idx ON ledger (user_id, id DESC);
