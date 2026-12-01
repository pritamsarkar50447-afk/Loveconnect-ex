const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const { test, before, after, beforeEach } = require("node:test");
const fs = require("node:fs");

let testEnv;
const PROJECT_ID = process.env.GCP_PROJECT || "demo-no-project";
const ALICE_UID = "alice_123";
const BOB_UID = "bob_456";
const CHARLIE_UID = "charlie_789";

const [emulatorHost, emulatorPortStr] = (
  process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8085"
).split(":");
const emulatorPort = parseInt(emulatorPortStr, 10);

function makeProfile(uid, overrides = {}) {
  const now = new Date(Date.now() - 2000);
  return {
    userId: uid,
    displayName: "Alice",
    age: 25,
    gender: "Woman",
    lookingFor: "Everyone",
    bio: "Coffee, design, and sunset walks.",
    city: "San Francisco",
    interests: ["Coffee", "Art", "Hiking"],
    photoData: "",
    verified: false,
    discoverable: true,
    showAge: true,
    showDistance: true,
    adultConfirmed: true,
    premiumTier: "free",
    latApprox: 37.7749,
    lngApprox: -122.4194,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makePrivateAccount(uid, overrides = {}) {
  const now = new Date(Date.now() - 2000);
  return {
    userId: uid,
    email: `${uid}@example.com`,
    birthDateIso: "2001-04-12",
    ageVerified: true,
    verificationMethod: "none",
    incognitoMode: false,
    pushEnabled: true,
    matchAlertsEnabled: true,
    messageAlertsEnabled: true,
    ageMinPref: 21,
    ageMaxPref: 36,
    maxDistanceKm: 50,
    premiumTier: "free",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

before(async () => {
  const rules = fs.readFileSync("./firestore.rules", "utf8");
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules,
      host: emulatorHost,
      port: emulatorPort,
    },
  });
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

beforeEach(async () => {
  if (testEnv) {
    await testEnv.clearFirestore();
  }
});

test("Unauthenticated user: denied across all collections", async () => {
  const unauth = testEnv.unauthenticatedContext().firestore();
  await assertFails(unauth.collection("profiles").where("discoverable", "==", true).get());
  await assertFails(unauth.collection("profiles").doc(ALICE_UID).set(makeProfile(ALICE_UID)));
  await assertFails(unauth.collection("matches").where("participantIds", "array-contains", ALICE_UID).get());
  await assertFails(unauth.collection("reports").where("reporterUid", "==", ALICE_UID).get());
});

test("18+ enforcement & profile creation/partial update parity", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();

  // Reject underage profile (age < 18)
  await assertFails(
    aliceDb.collection("profiles").doc(ALICE_UID).set(makeProfile(ALICE_UID, { age: 17 }))
  );

  // Reject missing adultConfirmed
  await assertFails(
    aliceDb.collection("profiles").doc(ALICE_UID).set(makeProfile(ALICE_UID, { adultConfirmed: false }))
  );

  // Reject ghost field / @DocumentId 'id' leakage
  await assertFails(
    aliceDb.collection("profiles").doc(ALICE_UID).set({ ...makeProfile(ALICE_UID), id: ALICE_UID })
  );

  // Valid create succeeds
  await assertSucceeds(
    aliceDb.collection("profiles").doc(ALICE_UID).set(makeProfile(ALICE_UID))
  );

  // Partial update succeeds while preserving createdAt
  await assertSucceeds(
    aliceDb.collection("profiles").doc(ALICE_UID).update({
      bio: "Updated bio for coffee lovers",
      verified: true,
      updatedAt: new Date(Date.now() - 500),
    })
  );

  // Reject immutable createdAt mutation
  await assertFails(
    aliceDb.collection("profiles").doc(ALICE_UID).update({
      createdAt: new Date(Date.now() - 100),
      updatedAt: new Date(Date.now() - 100),
    })
  );

  // Filtered discovery query succeeds; unfiltered query fails
  await assertSucceeds(
    aliceDb.collection("profiles").where("discoverable", "==", true).get()
  );
  await assertFails(aliceDb.collection("profiles").get());
});

test("PII isolation: private account doc is strictly owner-only", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();

  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).collection("private").doc("account").set(
      makePrivateAccount(ALICE_UID)
    )
  );

  // Bob cannot read or write Alice's private PII
  await assertFails(
    bobDb.collection("users").doc(ALICE_UID).collection("private").doc("account").get()
  );
  await assertFails(
    bobDb.collection("users").doc(ALICE_UID).collection("private").doc("account").update({
      premiumTier: "platinum",
      updatedAt: new Date(Date.now() - 500),
    })
  );
});

test("Mutual like, match creation, consent-based chat, and block/unmatch terminal rules", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const charlieDb = testEnv.authenticatedContext(CHARLIE_UID).firestore();

  await assertSucceeds(aliceDb.collection("profiles").doc(ALICE_UID).set(makeProfile(ALICE_UID)));
  await assertSucceeds(bobDb.collection("profiles").doc(BOB_UID).set(makeProfile(BOB_UID, { displayName: "Bob", gender: "Man" })));

  // Charlie cannot forge a match with Alice without mutual incoming_like
  const fakeMatchId = `${ALICE_UID}__${CHARLIE_UID}`;
  const now = new Date(Date.now() - 1000);
  await assertFails(
    charlieDb.collection("matches").doc(fakeMatchId).set({
      participantIds: [CHARLIE_UID, ALICE_UID],
      initiatorId: CHARLIE_UID,
      responderId: ALICE_UID,
      userOneId: CHARLIE_UID,
      userOneName: "Charlie",
      userOnePhoto: "",
      userOneVerified: false,
      userTwoId: ALICE_UID,
      userTwoName: "Alice",
      userTwoPhoto: "",
      userTwoVerified: false,
      status: "active",
      blockedBy: "",
      consentPausedBy: "",
      lastMessage: "",
      lastMessageSenderId: "",
      lastMessageAt: now,
      createdAt: now,
      updatedAt: now,
    })
  );

  // Bob likes Alice -> writes to his swipes and Alice's incoming_likes
  await assertSucceeds(
    bobDb.collection("users").doc(BOB_UID).collection("swipes").doc(ALICE_UID).set({
      userId: BOB_UID,
      targetUserId: ALICE_UID,
      direction: "LIKE",
      createdAt: now,
    })
  );
  await assertSucceeds(
    bobDb.collection("users").doc(ALICE_UID).collection("incoming_likes").doc(BOB_UID).set({
      fromUserId: BOB_UID,
      toUserId: ALICE_UID,
      fromName: "Bob",
      fromAge: 27,
      fromCity: "San Francisco",
      fromPhotoData: "",
      likeType: "LIKE",
      createdAt: now,
    })
  );

  // Alice likes Bob back and creates mutual match
  const matchId = `${ALICE_UID}__${BOB_UID}`;
  await assertSucceeds(
    aliceDb.collection("matches").doc(matchId).set({
      participantIds: [ALICE_UID, BOB_UID],
      initiatorId: ALICE_UID,
      responderId: BOB_UID,
      userOneId: ALICE_UID,
      userOneName: "Alice",
      userOnePhoto: "",
      userOneVerified: false,
      userTwoId: BOB_UID,
      userTwoName: "Bob",
      userTwoPhoto: "",
      userTwoVerified: false,
      status: "active",
      blockedBy: "",
      consentPausedBy: "",
      lastMessage: "It's a match!",
      lastMessageSenderId: ALICE_UID,
      lastMessageAt: now,
      createdAt: now,
      updatedAt: now,
    })
  );

  // Both participants can query their matches; Charlie cannot read or list
  await assertSucceeds(
    bobDb.collection("matches").where("participantIds", "array-contains", BOB_UID).get()
  );
  await assertFails(charlieDb.collection("matches").doc(matchId).get());

  // Consented chat message succeeds
  await assertSucceeds(
    aliceDb.collection("matches").doc(matchId).collection("messages").doc("msg_1").set({
      matchId,
      senderId: ALICE_UID,
      participantIds: [ALICE_UID, BOB_UID],
      text: "Hey Bob! Great to match with you.",
      messageType: "text",
      createdAt: now,
    })
  );

  // Bob can query messages in his own match using participantIds filter
  await assertSucceeds(
    bobDb.collection("matches").doc(matchId).collection("messages")
      .where("participantIds", "array-contains", BOB_UID).get()
  );

  // Charlie cannot read, list unfiltered, or send messages in Alice & Bob's chat
  await assertFails(
    charlieDb.collection("matches").doc(matchId).collection("messages").get()
  );
  await assertFails(
    charlieDb.collection("matches").doc(matchId).collection("messages").doc("msg_1").get()
  );
  await assertFails(
    charlieDb.collection("matches").doc(matchId).collection("messages").doc("msg_c").set({
      matchId,
      senderId: CHARLIE_UID,
      participantIds: [CHARLIE_UID, ALICE_UID],
      text: "Intrusion",
      messageType: "text",
      createdAt: now,
    })
  );

  // Bob pauses consent -> Alice cannot send messages while consent is paused
  await assertSucceeds(
    bobDb.collection("matches").doc(matchId).update({
      consentPausedBy: BOB_UID,
      updatedAt: new Date(Date.now() - 500),
    })
  );
  await assertFails(
    aliceDb.collection("matches").doc(matchId).collection("messages").doc("msg_2").set({
      matchId,
      senderId: ALICE_UID,
      participantIds: [ALICE_UID, BOB_UID],
      text: "Are you there?",
      messageType: "text",
      createdAt: new Date(Date.now() - 300),
    })
  );

  // Alice blocks the match -> terminal state, further updates denied
  await assertSucceeds(
    aliceDb.collection("matches").doc(matchId).update({
      status: "blocked",
      blockedBy: ALICE_UID,
      updatedAt: new Date(Date.now() - 200),
    })
  );
  await assertFails(
    bobDb.collection("matches").doc(matchId).update({
      status: "active",
      blockedBy: "",
      updatedAt: new Date(Date.now() - 100),
    })
  );
});

test("Safety reports & blocked users: immutable reports and owner-only blocks", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const now = new Date(Date.now() - 1000);

  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).collection("blocked").doc(BOB_UID).set({
      userId: ALICE_UID,
      blockedUserId: BOB_UID,
      blockedName: "Bob",
      reason: "Harassment",
      createdAt: now,
    })
  );
  await assertFails(
    bobDb.collection("users").doc(ALICE_UID).collection("blocked").get()
  );

  await assertSucceeds(
    aliceDb.collection("reports").doc("rep_1").set({
      reporterUid: ALICE_UID,
      reportedUid: BOB_UID,
      reason: "fake_profile",
      details: "Impersonation suspected",
      status: "submitted",
      createdAt: now,
    })
  );
  // Reports cannot be read by others or deleted/modified
  await assertFails(bobDb.collection("reports").doc("rep_1").get());
  await assertFails(aliceDb.collection("reports").doc("rep_1").delete());
});
