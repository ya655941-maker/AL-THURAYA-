import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 3291;
const BASE = `http://127.0.0.1:${PORT}`;

test('production without SMS provider never returns the OTP code to the caller', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thuraya-guard-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(PORT),
    DATA_DIR: dataDir,
    NODE_ENV: 'production',
    DATABASE_URL: '',
    SUPABASE_URL: '',
    SUPABASE_SERVICE_ROLE_KEY: '',
    SESSION_SECRET: '',
    TWILIO_ACCOUNT_SID: '',
    TWILIO_AUTH_TOKEN: '',
    TWILIO_PHONE_NUMBER: '',
  };
  delete env.THURAYA_ALLOW_SANDBOX_OTP;
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], { cwd: process.cwd(), env, stdio: 'ignore' });
  try {
    let ready = false;
    for (let i = 0; i < 60 && !ready; i++) {
      try { ready = (await fetch(`${BASE}/api/health`)).ok; } catch { /* starting */ }
      if (!ready) await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(ready, 'server did not start');
    const res = await fetch(`${BASE}/api/auth/request-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '+967771234567' }),
    });
    const body = await res.json() as Record<string, unknown>;
    assert.equal(res.status, 502);
    assert.equal(body.sandboxOtp, undefined);
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
