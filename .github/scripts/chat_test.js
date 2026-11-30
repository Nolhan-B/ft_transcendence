import process from "node:process";

// Allow self-signed certificates for fetch and WebSocket locally
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const WebSocket = globalThis.WebSocket ?? (await import("ws")).WebSocket;

const API_URL = process.env.API_URL || "https://localhost:8443";
const WS_URL = process.env.WS_URL || "wss://localhost:8443/api/chat/ws";

const assert = (condition, message) => {
  if (!condition) {
    console.error(`❌ FAILED: ${message}`);
    process.exit(1);
  }
};

const createAccount = async (prefix) => {
  const res = await fetch(`${API_URL}/api/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: `${prefix}_${Date.now()}@test.com`,
      username: `${prefix}_${Math.floor(Math.random() * 10000)}`,
      password: "password123"
    })
  });
  if (!res.ok) {
    throw new Error(`Account creation error ${prefix}: ${res.statusText}`);
  }
  const data = await res.json();
  // The session is only in the HttpOnly cookie (audit F-08): read it
  // from Set-Cookie, like a browser
  const cookie = res.headers.get("set-cookie")?.match(/access_token=([^;]+)/);
  if (!cookie) throw new Error(`No session cookie for ${prefix}`);
  return { ...data, token: cookie[1] };
};

const withTimeout = (promise, ms = 5000) => {
  let timeoutId;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error("Test timeout exceeded")), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timeoutId));
};

(async () => {
  try {
    console.log("🚀 Starting the Chat E2E test suite...");

    const alice = await createAccount("ci_alice");
    const bob = await createAccount("ci_bob");
    console.log("✅ Test accounts created.");

    // Direct messages are for friends only (audit F-11): Alice and
    // Bob become friends before the tests
    const request = await fetch(`${API_URL}/api/user/friends/request/${bob.user.id}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.token}` },
    });
    assert(request.ok, `Friend request refused (${request.status})`);
    const accept = await fetch(`${API_URL}/api/user/friends/accept/${alice.user.id}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bob.token}` },
    });
    assert(accept.ok, `Friend acceptance refused (${accept.status})`);
    console.log("✅ Alice and Bob are friends.");

    // A stranger cannot write to them
    const carol = await createAccount("ci_carol");
    await withTimeout(new Promise((resolve, reject) => {
      const wsCarol = new WebSocket(`${WS_URL}?token=${carol.token}`);
      wsCarol.addEventListener("open", () => {
        wsCarol.send(JSON.stringify({
          type: "direct_message",
          receiverId: alice.user.id,
          content: "Hello stranger",
        }));
      });
      wsCarol.addEventListener("message", (event) => {
        const data = JSON.parse(event.data);
        wsCarol.close();
        if (data.type === "error" && /not friends/.test(data.message)) resolve();
        else reject(new Error(`Message from a stranger accepted: ${event.data}`));
      });
    }));
    console.log("✅ Message from a non-friend refused.");

    // ==========================================
    // TEST 1: Real-time send & REST history
    // ==========================================
    await withTimeout(new Promise((resolve, reject) => {
      const wsAlice = new WebSocket(`${WS_URL}?token=${alice.token}`);
      const wsBob = new WebSocket(`${WS_URL}?token=${bob.token}`);

      wsBob.addEventListener("message", async (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data.type === "direct_message" && data.content === "Hello CI Realtime") {
            console.log("✅ Real-time message received by Bob!");

            const historyRes = await fetch(
              `${API_URL}/api/chat/conversations/${alice.user.id}/messages`,
              { headers: { Authorization: `Bearer ${bob.token}` } }
            );
            assert(historyRes.ok, "Fetching the REST history failed");
            const historyData = await historyRes.json();
            assert(historyData.messages && historyData.messages.length > 0, "The message history is empty");
            console.log("✅ REST history OK!");

            wsAlice.close();
            wsBob.close();
            resolve();
          }
        } catch (err) {
          reject(err);
        }
      });

      Promise.all([
        new Promise((r) => wsAlice.addEventListener("open", r)),
        new Promise((r) => wsBob.addEventListener("open", r)),
      ]).then(() => {
        wsAlice.send(JSON.stringify({
          type: "direct_message",
          receiverId: bob.user.id,
          content: "Hello CI Realtime"
        }));
      });
    }));

    // ==========================================
    // TEST 2: Offline message delivery
    // ==========================================
    await withTimeout(new Promise((resolve, reject) => {
      const wsAliceOff = new WebSocket(`${WS_URL}?token=${alice.token}`);

      wsAliceOff.addEventListener("open", () => {
        console.log("📨 Alice sends a message to Bob (who is offline)...");
        wsAliceOff.send(JSON.stringify({
          type: "direct_message",
          receiverId: bob.user.id,
          content: "Offline message for Bob"
        }));
      });

      wsAliceOff.addEventListener("message", () => {
        wsAliceOff.close();
        console.log("✅ Offline message saved in DB. Connecting Bob...");

        const wsBobOff = new WebSocket(`${WS_URL}?token=${bob.token}`);
        wsBobOff.addEventListener("message", (event) => {
          try {
            const data = JSON.parse(event.data);
            if (data.content === "Offline message for Bob") {
              console.log("✅ Bob received his pending message on connection!");
              wsBobOff.close();
              resolve();
            }
          } catch (err) {
            reject(err);
          }
        });
      });
    }));

    // ==========================================
    // TEST 3: Game invite (game_invite)
    // ==========================================
    await withTimeout(new Promise((resolve, reject) => {
      const wsAliceGame = new WebSocket(`${WS_URL}?token=${alice.token}`);
      const wsBobGame = new WebSocket(`${WS_URL}?token=${bob.token}`);
      const testRoomId = "room-test-uuid-42";

      wsBobGame.addEventListener("message", async (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data.type === "direct_message" && data.messageType === "game_invite") {
            assert(data.gameRoomId === testRoomId, `wrong gameRoomId: expected ${testRoomId}, got ${data.gameRoomId}`);
            assert(data.content === "Come play Pong!", "Wrong invite content");
            console.log("✅ Real-time game invite received by Bob with the right roomId!");

            const historyRes = await fetch(
              `${API_URL}/api/chat/conversations/${alice.user.id}/messages`,
              { headers: { Authorization: `Bearer ${bob.token}` } }
            );
            assert(historyRes.ok, "Fetching the history for the invite failed");
            const historyData = await historyRes.json();
            const inviteMsg = historyData.messages.find((m) => m.gameRoomId === testRoomId);
            assert(inviteMsg !== undefined, "The game invite is not in the REST history");
            assert(inviteMsg.messageType === "game_invite", "The messageType in the database is not 'game_invite'");
            console.log("✅ Game invite found in the REST history!");

            wsAliceGame.close();
            wsBobGame.close();
            resolve();
          }
        } catch (err) {
          reject(err);
        }
      });

      Promise.all([
        new Promise((r) => wsAliceGame.addEventListener("open", r)),
        new Promise((r) => wsBobGame.addEventListener("open", r)),
      ]).then(() => {
        console.log("🎮 Alice sends a game invite to Bob...");
        wsAliceGame.send(JSON.stringify({
          type: "direct_message",
          receiverId: bob.user.id,
          content: "Come play Pong!",
          messageType: "game_invite",
          gameRoomId: testRoomId
        }));
      });
    }));

    // ==========================================
    // TEST 4: several tabs per user
    // ==========================================
    // Each tab has its socket: all receive the messages, the sender's
    // too, and closing a tab does not cut the others
    const openTab = (user) => new Promise((resolve, reject) => {
      const ws = new WebSocket(`${WS_URL}?token=${user.token}`);
      const inbox = [];
      ws.addEventListener("message", (e) => inbox.push(JSON.parse(e.data)));
      ws.addEventListener("open", () => resolve({ ws, inbox }));
      ws.addEventListener("error", reject);
    });
    const waitIn = async (tab, pred, label) => {
      for (let i = 0; i < 100; i++) {
        if (tab.inbox.some(pred)) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`${label}: nothing received (${JSON.stringify(tab.inbox)})`);
    };
    const isDm = (content) => (m) => m.type === "direct_message" && m.content === content;

    const aliceTab1 = await openTab(alice);
    const aliceTab2 = await openTab(alice);
    const bobTab1 = await openTab(bob);
    const bobTab2 = await openTab(bob);
    // Let the server finish the session check of the four sockets
    await new Promise((r) => setTimeout(r, 500));

    aliceTab1.ws.send(JSON.stringify({ type: "direct_message", receiverId: bob.user.id, content: "Two tabs" }));
    await waitIn(bobTab1, isDm("Two tabs"), "Bob's tab 1");
    await waitIn(bobTab2, isDm("Two tabs"), "Bob's tab 2");
    await waitIn(aliceTab2, isDm("Two tabs"), "Alice's other tab (sender)");
    console.log("✅ Message received on all tabs, the sender's included.");

    bobTab1.ws.close();
    await new Promise((r) => setTimeout(r, 300));
    aliceTab1.ws.send(JSON.stringify({ type: "direct_message", receiverId: bob.user.id, content: "One closed tab" }));
    await waitIn(bobTab2, isDm("One closed tab"), "Bob's remaining tab");
    console.log("✅ Closing a tab does not cut the others.");

    // Friend event pushed by the user service: on all tabs
    const dave = await createAccount("ci_dave");
    const bobTab3 = await openTab(bob);
    await new Promise((r) => setTimeout(r, 500));
    const friendReq = await fetch(`${API_URL}/api/user/friends/request/${bob.user.id}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${dave.token}` },
    });
    assert(friendReq.ok, `Dave's friend request refused (${friendReq.status})`);
    const isFriendReq = (m) => m.type === "friend_request_received";
    await waitIn(bobTab2, isFriendReq, "Friend request on Bob's tab 2");
    await waitIn(bobTab3, isFriendReq, "Friend request on Bob's tab 3");
    console.log("✅ Friend event received on all tabs.");

    // ==========================================
    // TEST 5 : blocage
    // ==========================================
    const eve = await createAccount("ci_eve");
    const frank = await createAccount("ci_frank");
    const asUser = (user, method, path) =>
      fetch(`${API_URL}/api/user${path}`, {
        method,
        headers: { Authorization: `Bearer ${user.token}` },
      });
    await asUser(eve, "POST", `/friends/request/${frank.user.id}`);
    const frankAccept = await asUser(frank, "POST", `/friends/accept/${eve.user.id}`);
    assert(frankAccept.ok, `Eve et Frank doivent devenir amis (${frankAccept.status})`);

    // Message envoye pendant que Frank est absent, puis Frank bloque Eve :
    // il ne doit pas le recevoir en se connectant
    const eveTab = await openTab(eve);
    await new Promise((r) => setTimeout(r, 500));
    eveTab.ws.send(JSON.stringify({ type: "direct_message", receiverId: frank.user.id, content: "Avant le blocage" }));
    await new Promise((r) => setTimeout(r, 500));
    const block = await asUser(frank, "POST", `/blocks/${eve.user.id}`);
    assert(block.ok, `Le blocage doit réussir (${block.status})`);
    const frankTab1 = await openTab(frank);
    await new Promise((r) => setTimeout(r, 1500));
    assert(
      !frankTab1.inbox.some(isDm("Avant le blocage")),
      "Un message en attente d'une personne bloquée ne doit pas être livré",
    );
    console.log("✅ Messages en attente d'un utilisateur bloqué non livrés.");

    // Frank bloque depuis un autre onglet : cet onglet-ci retire Eve aussi
    await asUser(frank, "DELETE", `/blocks/${eve.user.id}`);
    await asUser(frank, "POST", `/blocks/${eve.user.id}`);
    await waitIn(
      frankTab1,
      (m) => m.type === "friend_removed" && m.userId === eve.user.id,
      "Blocage depuis un autre onglet de Frank",
    );
    console.log("✅ Les autres onglets de celui qui bloque sont prévenus.");

    // Bloquer et debloquer en meme temps : jamais d'erreur serveur
    const race = await Promise.all(
      ["DELETE", "POST", "DELETE", "POST", "DELETE", "POST"].map((m) =>
        asUser(frank, m, `/blocks/${eve.user.id}`).then((r) => r.status),
      ),
    );
    assert(race.every((s) => s < 500), `Blocage concurrent : erreur serveur (${race.join(",")})`);
    console.log("✅ Bloquer et débloquer en même temps ne casse rien.");

    for (const tab of [aliceTab1, aliceTab2, bobTab2, bobTab3, eveTab, frankTab1]) tab.ws.close();

    console.log("🎉 All chat E2E tests passed!");
    process.exit(0);
  } catch (err) {
    console.error("❌ E2E TEST FAILED:", err);
    process.exit(1);
  }
})();