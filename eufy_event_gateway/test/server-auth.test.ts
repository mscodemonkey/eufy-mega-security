/**
 * Tests the gateway's HTTP authentication helpers and challenge presentation.
 *
 * Cases cover bearer comparison, HMAC stream-token expiry/signatures, and safe
 * CAPTCHA page output through owned loopback servers and temporary storage.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { captchaDataUri, captchaResultMessage, createStreamToken, GatewayServer, isBearerAuthorized, validateStreamToken } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import { GatewayState } from "../src/domain/gateway-state.js";
import { GeneralRtcPreparationError, VerificationCodeCooldownError, type CameraProvider, type CaptchaProvider } from "../src/provider/provider.js";
import { SnapshotStore } from "../src/storage/snapshot-store.js";
import type { LiveStreamManager } from "../src/stream/live-stream-manager.js";

test("compares bearer credentials without accepting malformed values", () => {
  assert.equal(isBearerAuthorized("Bearer long-random-token", "long-random-token"), true);
  assert.equal(isBearerAuthorized("Bearer wrong-token", "long-random-token"), false);
  assert.equal(isBearerAuthorized(undefined, "long-random-token"), false);
});

test("limits stream URLs to one camera and a ten-minute retry window", () => {
  const token = createStreamToken("T8113ABC", 1_600, "long-random-token");
  assert.equal(validateStreamToken("T8113ABC", token, "long-random-token", 1_000), true);
  assert.equal(validateStreamToken("T8113OTHER", token, "long-random-token", 1_000), false);
  assert.equal(validateStreamToken("T8113ABC", token, "long-random-token", 1_601), false);
  assert.equal(validateStreamToken("T8113ABC", token, "wrong-token", 1_000), false);
  assert.equal(validateStreamToken(
    "T8113ABC",
    createStreamToken("T8113ABC", 1_661, "long-random-token"),
    "long-random-token",
    1_000,
  ), false);
});

test("renders Eufy CAPTCHA image data without allowing attribute injection", () => {
  assert.equal(captchaDataUri("YWJj"), "data:image/jpeg;base64,YWJj");
  assert.equal(
    captchaDataUri('data:image/png;base64,YWJj\" onerror=\"alert(1)'),
    "data:image/png;base64,YWJj&quot; onerror=&quot;alert(1)",
  );
});

test("keeps CAPTCHA results in the app with clear retry and success messages", () => {
  assert.match(captchaResultMessage(true), /Try the new challenge/);
  assert.match(captchaResultMessage(false), /accepted/);
  assert.doesNotMatch(captchaResultMessage(false), /close this page/i);
});

for (const errorMessage of [
  "Mega request failed (10019: Eufy rejected the login, which the inspected official app version classifies as too many incorrect password attempts. Stop repeated login attempts) operation=login",
  "Eufy did not accept the CAPTCHA answer",
]) {
  test(`CAPTCHA submission presents a neutral sign-in failure for ${errorMessage}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "eufy-auth-http-"));
    let submissions = 0;
    const captcha: CaptchaProvider = {
      getCaptchaChallenge: () => ({ id: "synthetic", image: "data:image/png;base64,AA==" }),
      isVerificationRequired: () => false,
      submitCaptcha: async answer => {
        assert.equal(answer, "ABCD");
        submissions++;
        throw new Error(errorMessage);
      },
      submitVerification: async () => { assert.fail("verification must not be submitted"); },
    };
    const server = new GatewayServer({ ...loadConfig({}), port: 0 }, new GatewayState(), new SnapshotStore(directory),
      {} as LiveStreamManager, {} as CameraProvider, null, captcha);
    try {
      await server.listen();
      const url = `http://127.0.0.1:${server.port}/`;
      const page = await (await fetch(url)).text();
      const version = /name="challenge_version" value="([^"]+)"/.exec(page)?.[1];
      assert.ok(version);
      const response = await fetch(url, {
        method: "POST", body: new URLSearchParams({ answer: "ABCD", challenge_version: version }),
      });
      assert.equal(response.status, 200);
      const body = await response.text();
      assert.ok(body.includes(`Eufy could not complete sign-in: ${errorMessage}`));
      assert.equal(body.includes("Eufy did not accept the answer:"), false);
      assert.equal(submissions, 1);
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("disables the verification form while Eufy checks the code", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eufy-auth-http-"));
  const captcha: CaptchaProvider = {
    getCaptchaChallenge: () => null,
    isVerificationRequired: () => true,
    submitCaptcha: async () => { assert.fail("CAPTCHA must not be submitted"); },
    submitVerification: async () => { assert.fail("verification must not be submitted"); },
  };
  const server = new GatewayServer({ ...loadConfig({}), port: 0 }, new GatewayState(), new SnapshotStore(directory),
    {} as LiveStreamManager, {} as CameraProvider, null, captcha);
  try {
    await server.listen();
    const body = await (await fetch(`http://127.0.0.1:${server.port}/`)).text();
    assert.match(body, /id="verification-form"/);
    assert.match(body, /button\.disabled=true/);
    assert.match(body, /Checking code\.\.\./);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("shares one in-flight verification attempt across duplicate submissions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eufy-auth-http-"));
  let submissions = 0;
  let signalVerificationStarted!: () => void;
  let completeVerification!: () => void;
  const verificationStarted = new Promise<void>(resolve => { signalVerificationStarted = resolve; });
  const verification = new Promise<void>(resolve => { completeVerification = resolve; });
  const captcha: CaptchaProvider = {
    getCaptchaChallenge: () => null,
    isVerificationRequired: () => true,
    submitCaptcha: async () => { assert.fail("CAPTCHA must not be submitted"); },
    submitVerification: async code => {
      assert.equal(code, "123456");
      submissions++;
      signalVerificationStarted();
      await verification;
    },
  };
  const server = new GatewayServer({ ...loadConfig({}), port: 0 }, new GatewayState(), new SnapshotStore(directory),
    {} as LiveStreamManager, {} as CameraProvider, null, captcha);
  try {
    await server.listen();
    const submit = (): Promise<Response> => fetch(`http://127.0.0.1:${server.port}/`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "code=123456",
    });
    const first = submit();
    await verificationStarted;
    const second = submit();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(submissions, 1);
    completeVerification();
    for (const response of await Promise.all([first, second])) {
      assert.equal(response.status, 200);
      assert.match(await response.text(), /Verification accepted\./);
    }
    assert.equal(submissions, 1);
  } finally {
    completeVerification();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("does not submit an answer after the displayed CAPTCHA has changed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eufy-auth-http-"));
  let challenge = { id: "private-fixture-first", image: "AA==" };
  const captcha: CaptchaProvider = {
    getCaptchaChallenge: () => challenge,
    isVerificationRequired: () => false,
    submitCaptcha: async () => { assert.fail("stale answers must stay local"); },
    submitVerification: async () => { assert.fail("verification must not be submitted"); },
  };
  const server = new GatewayServer({ ...loadConfig({}), port: 0 }, new GatewayState(), new SnapshotStore(directory),
    {} as LiveStreamManager, {} as CameraProvider, null, captcha);
  try {
    await server.listen();
    const url = `http://127.0.0.1:${server.port}/`;
    const page = await (await fetch(url)).text();
    assert.doesNotMatch(page, /private-fixture-first/);
    const version = /name="challenge_version" value="([^"]+)"/.exec(page)?.[1];
    assert.ok(version);
    challenge = { id: "private-fixture-next", image: "AQ==" };
    const response = await fetch(url, {
      method: "POST", body: new URLSearchParams({ answer: "ABCD", challenge_version: version }),
    });
    assert.match(await response.text(), /sign-in challenge changed/);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("keeps overlapping CAPTCHA submissions local while the first answer is checked", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eufy-auth-http-"));
  const submission = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let calls = 0;
  const captcha: CaptchaProvider = {
    getCaptchaChallenge: () => ({ id: "synthetic", image: "AA==" }),
    isVerificationRequired: () => false,
    submitCaptcha: async () => {
      calls++;
      started.resolve();
      await submission.promise;
    },
    submitVerification: async () => { assert.fail("verification must not be submitted"); },
  };
  const server = new GatewayServer({ ...loadConfig({}), port: 0 }, new GatewayState(), new SnapshotStore(directory),
    {} as LiveStreamManager, {} as CameraProvider, null, captcha);
  try {
    await server.listen();
    const url = `http://127.0.0.1:${server.port}/`;
    const page = await (await fetch(url)).text();
    const version = /name="challenge_version" value="([^"]+)"/.exec(page)?.[1];
    assert.ok(version);
    const post = (answer: string) => fetch(url, {
      method: "POST", body: new URLSearchParams({ answer, challenge_version: version }),
    });
    const first = post("ABCD");
    await started.promise;
    assert.match(await (await post("EFGH")).text(), /already being checked/);
    assert.equal(calls, 1);
    submission.resolve();
    assert.equal((await first).status, 200);
  } finally {
    submission.resolve();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

/** Serve one synthetic challenge provider on an owned loopback port. */
async function withAuthServer(captcha: CaptchaProvider, run: (url: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "eufy-auth-http-"));
  const server = new GatewayServer({ ...loadConfig({}), port: 0 }, new GatewayState(), new SnapshotStore(directory),
    {} as LiveStreamManager, {} as CameraProvider, null, captcha);
  try {
    await server.listen();
    await run(`http://127.0.0.1:${server.port}/`);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
}

const post = (url: string, body: string): Promise<Response> => fetch(url, {
  method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body,
});

/** Submit the current gateway form rather than inventing a resend request. */
async function requestNewCode(url: string): Promise<Response> {
  const page = await (await fetch(url)).text();
  const form = /name="resend_version" value="([A-Za-z0-9_-]+)"/.exec(page);
  assert.ok(form?.[1]);
  return post(url, new URLSearchParams({ resend: "1", resend_version: form[1] }).toString());
}

test("a new code requires the gateway's sign-in form", async () => {
  const captcha: CaptchaProvider = {
    getCaptchaChallenge: () => null,
    isVerificationRequired: () => true,
    submitCaptcha: async () => { assert.fail("CAPTCHA must not be submitted"); },
    submitVerification: async () => { assert.fail("verification must not be submitted"); },
    requestVerificationCode: async () => { assert.fail("an invalid form must not request a code"); },
  };
  await withAuthServer(captcha, async url => {
    for (const body of ["resend=1", "resend=1&resend_version=wrong"]) {
      assert.match(await (await post(url, body)).text(), /Open the current sign-in page/);
    }
  });
});

test("offers a new code only while a verification is pending", async () => {
  let pending = true;
  const captcha: CaptchaProvider = {
    getCaptchaChallenge: () => null,
    isVerificationRequired: () => pending,
    submitCaptcha: async () => { assert.fail("CAPTCHA must not be submitted"); },
    submitVerification: async () => { assert.fail("verification must not be submitted"); },
    requestVerificationCode: async () => { assert.fail("a new code must not be requested"); },
  };
  await withAuthServer(captcha, async url => {
    const page = await (await fetch(url)).text();
    assert.match(page, /<form id="resend-form" method="post" action=""><input type="hidden" name="resend" value="1">/);
    assert.match(page, />Send a new code</);
    assert.match(page, /<p>If the code has expired or no email arrived, ask Eufy for a new one\. Each new code replaces the one before\.<\/p>/);
    assert.match(page, /Requesting code\.\.\./);
    pending = false;
    assert.doesNotMatch(await (await fetch(url)).text(), /name="resend"/);
  });
  const { requestVerificationCode: _omitted, ...withoutResend } = captcha;
  pending = true;
  await withAuthServer(withoutResend, async url => {
    const page = await (await fetch(url)).text();
    assert.match(page, /id="verification-form"/);
    assert.doesNotMatch(page, /name="resend"/);
  });
});

test("greys out Send a new code with a countdown until it can be used", async () => {
  let wait = 42;
  const captcha: CaptchaProvider = {
    getCaptchaChallenge: () => null,
    isVerificationRequired: () => true,
    submitCaptcha: async () => { assert.fail("CAPTCHA must not be submitted"); },
    submitVerification: async () => { assert.fail("verification must not be submitted"); },
    requestVerificationCode: async () => { wait = 60; },
    verificationCodeRequestDelaySeconds: () => wait,
  };
  await withAuthServer(captcha, async url => {
    const waiting = await (await fetch(url)).text();
    assert.match(waiting, /<button id="resend-submit" type="submit" data-wait="42" disabled>Send a new code in 42 s<\/button>/);
    assert.match(waiting, /button\.disabled=false;button\.textContent="Send a new code"/, "the page enables it when the countdown ends");
    const sent = await (await requestNewCode(url)).text();
    assert.match(sent, /<p role="status">A new code was requested\./);
    assert.match(sent, /data-wait="60" disabled>Send a new code in 60 s</);
    for (const value of [0, -5, Number.NaN]) {
      wait = value;
      assert.match(await (await fetch(url)).text(), /<button id="resend-submit" type="submit">Send a new code<\/button>/);
    }
  });
});

test("reports a new code request, its spacing and a refusal without submitting a code", async () => {
  const outcomes = [
    async () => undefined,
    async () => { throw new VerificationCodeCooldownError(42); },
    async () => { throw new Error("Mega request failed (100: fixture) operation=login"); },
    async () => { throw new GeneralRtcPreparationError("preparing"); },
  ];
  let requests = 0;
  const captcha: CaptchaProvider = {
    getCaptchaChallenge: () => null,
    isVerificationRequired: () => true,
    submitCaptcha: async () => { assert.fail("CAPTCHA must not be submitted"); },
    submitVerification: async () => { assert.fail("verification must not be submitted"); },
    requestVerificationCode: () => outcomes[requests++]!(),
  };
  await withAuthServer(captcha, async url => {
    const sent = await (await requestNewCode(url)).text();
    assert.match(sent, /<p role="status">A new code was requested\. It replaces the earlier code, so enter the code from the newest Eufy email\.<\/p>/);
    assert.match(sent, /id="verification-form"/);
    const spaced = await (await requestNewCode(url)).text();
    assert.match(spaced, /Eufy sent a code less than a minute ago\. Check your email, or try again in 42 seconds\./);
    assert.doesNotMatch(spaced, /could not send/);
    assert.match(await (await requestNewCode(url)).text(), /Eufy could not send a new code: Mega request failed \(100: fixture\) operation=login/);
    assert.match(await (await requestNewCode(url)).text(), /Video sign-in preparation is waiting for this code\. Restart the app to ask for a new one\./);
    assert.equal(requests, 4);
  });
});

for (const refusal of ["Eufy did not accept the verification code", "Mega request failed (26006: fixture) operation=login"]) {
  test(`a refused code points to a new code for ${refusal}`, async () => {
    let pending = true;
    const captcha: CaptchaProvider = {
      getCaptchaChallenge: () => null,
      isVerificationRequired: () => pending,
      submitCaptcha: async () => { assert.fail("CAPTCHA must not be submitted"); },
      submitVerification: async () => { throw new Error(refusal); },
      requestVerificationCode: async () => { assert.fail("a new code must not be requested"); },
    };
    await withAuthServer(captcha, async url => {
      const body = await (await post(url, "code=111111")).text();
      const detail = refusal.startsWith("Eufy") ? "" : `: ${refusal}`;
      assert.ok(body.includes(`Eufy did not accept the verification code${detail}. Only the code in the newest Eufy email works. If it has expired or was mistyped, select Send a new code.`));
      assert.doesNotMatch(body, /code: Eufy did not accept/);
      assert.match(body, /name="resend"/);
      pending = false;
      assert.doesNotMatch(await (await post(url, "code=111111")).text(), /Send a new code/);
    });
  });
}

test("shares one in-flight new code request and keeps codes local until it finishes", async () => {
  const request = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let requests = 0;
  const captcha: CaptchaProvider = {
    getCaptchaChallenge: () => null,
    isVerificationRequired: () => true,
    submitCaptcha: async () => { assert.fail("CAPTCHA must not be submitted"); },
    submitVerification: async () => { assert.fail("a code must not be checked while a new one is requested"); },
    requestVerificationCode: async () => { requests++; started.resolve(); await request.promise; },
  };
  try {
    await withAuthServer(captcha, async url => {
      const first = requestNewCode(url);
      await started.promise;
      const second = requestNewCode(url);
      assert.match(await (await post(url, "code=123456")).text(), /A new code is being requested\. Enter the code from the newest Eufy email once it arrives\./);
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(requests, 1);
      request.resolve();
      for (const response of await Promise.all([first, second])) assert.match(await response.text(), /A new code was requested\./);
    });
  } finally { request.resolve(); }
});

test("does not request a new code while a code is being checked", async () => {
  const verification = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const captcha: CaptchaProvider = {
    getCaptchaChallenge: () => null,
    isVerificationRequired: () => true,
    submitCaptcha: async () => { assert.fail("CAPTCHA must not be submitted"); },
    submitVerification: async () => { started.resolve(); await verification.promise; },
    requestVerificationCode: async () => { assert.fail("a new code must not be requested while a code is checked"); },
  };
  try {
    await withAuthServer(captcha, async url => {
      const checking = post(url, "code=123456");
      await started.promise;
      assert.match(await (await requestNewCode(url)).text(), /A verification code is already being checked\./);
      verification.resolve();
      assert.match(await (await checking).text(), /Verification accepted\./);
    });
  } finally { verification.resolve(); }
});
