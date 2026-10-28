import { test } from "node:test";
import assert from "node:assert/strict";
import { FakePhone } from "../src/phone/fake.ts";
import { attachRelay } from "../src/relay.ts";

test("ping gets pong", async () => {
  const phone = new FakePhone();
  attachRelay(phone);
  await phone.deliver("  Ping ");
  assert.equal(phone.last, "pong 🏓");
});

test("other texts are acknowledged", async () => {
  const phone = new FakePhone();
  attachRelay(phone);
  await phone.deliver("@claude build a site");
  assert.match(phone.last ?? "", /@claude build a site/);
});
