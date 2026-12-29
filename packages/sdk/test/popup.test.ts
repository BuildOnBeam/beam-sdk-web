import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { BeamClient, ChainId } from '../src';
import { AXIOS_INSTANCE } from '../src/lib/api/beam-axios-client';
import { BeamConfiguration } from '../src/lib/config';
import { StorageKey, StorageService } from '../src/lib/storage';
import { SessionManager } from '../src/sessionManager';

const ENTITY_ID = 'my-entity';
const AUTH_URL = 'https://identity.preview.onbeam.com';
const ADDRESS = `0x${'11'.repeat(20)}`;

type Popup = { closed: boolean; url?: string; window?: unknown };

let popups: Popup[];
let listeners: Set<(event: any) => void>;
let timers: Set<unknown>;
let clickCloseOnOverlay: () => void;
let clickTryAgain: () => void;
let popupsBlocked: boolean;
let overlaysShown: number;

beforeEach(() => {
  popups = [];
  listeners = new Set();
  timers = new Set();
  popupsBlocked = false;
  overlaysShown = 0;

  mock.timers.reset();
  mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });

  // Keep track of the timers that are still running
  const { setInterval, clearInterval, setTimeout } = globalThis;
  mock.method(globalThis, 'setTimeout', (callback: any, delay: number) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      callback();
    }, delay);
    timers.add(timer);
    return timer;
  });
  mock.method(globalThis, 'setInterval', (callback: any, delay: number) => {
    const timer = setInterval(callback, delay);
    timers.add(timer);
    return timer;
  });
  mock.method(globalThis, 'clearInterval', (timer: any) => {
    timers.delete(timer);
    clearInterval(timer);
  });

  /** Accepts any property access or call, so the overlay can render nothing */
  const anything: any = new Proxy(() => {}, {
    get: (_, name) =>
      name === 'getElementById'
        ? (id: string) => buttons[id] ?? anything
        : anything,
    set: () => true,
    apply: () => anything,
  });
  const buttons: Record<string, unknown> = {
    'beam-overlay-close': {
      addEventListener: (_: string, listener: () => void) => {
        clickCloseOnOverlay = listener;
      },
    },
    'beam-overlay-try-again': {
      addEventListener: (_: string, listener: () => void) => {
        clickTryAgain = listener;
      },
      removeEventListener() {},
    },
  };
  const createOverlay = () => {
    overlaysShown++;
    return {
      setAttribute() {},
      attachShadow: () => anything,
      shadowRoot: anything,
      remove: () => {
        overlaysShown--;
      },
    };
  };

  const stored = new Map<string, string>();

  Object.assign(globalThis, {
    document: {
      head: anything,
      body: anything,
      getElementById: () => null,
      createElement: (name: string) =>
        name === 'div' ? createOverlay() : anything,
    },
    CSSStyleSheet: class {
      replaceSync() {}
    },
    window: {
      localStorage: {
        getItem: (name: string) => stored.get(name) ?? null,
        setItem: (name: string, value: string) => stored.set(name, value),
        removeItem: (name: string) => stored.delete(name),
      },
      addEventListener: (_: string, listener: any) => listeners.add(listener),
      removeEventListener: (_: string, listener: any) =>
        listeners.delete(listener),
      open: () => {
        if (popupsBlocked) return null;

        const popup: Popup = { closed: false };
        popups.push(popup);
        popup.window = {
          get closed() {
            return popup.closed;
          },
          focus() {},
          close() {
            popup.closed = true;
          },
          location: {
            set href(url: string) {
              popup.url = url;
            },
          },
        };
        return popup.window;
      },
    },
  });

  AXIOS_INSTANCE.defaults.adapter = async (config: any) => ({
    data: { id: 'my-request', url: `${AUTH_URL}/connect/my-request` },
    status: 200,
    statusText: 'OK',
    headers: {},
    config,
  });
});

const config = {
  chains: [
    { id: ChainId.BEAM_TESTNET, publishableKey: 'test', isPreview: true },
  ],
  chainId: ChainId.BEAM_TESTNET,
};

const createClient = () => new BeamClient(config);

/** For the calls that games make through the wallet provider, which itself needs a network */
const createSessionManager = () =>
  new SessionManager({
    config: new BeamConfiguration(config),
    storage: new StorageService(window.localStorage),
  });

/** Lets the promises of the SDK continue */
const settle = () => new Promise((resolve) => setImmediate(resolve));

type Call = { result?: unknown; error?: Error };

/** Keeps track of a call and waits until its popup shows the request */
const track = async (promise: Promise<unknown>) => {
  const call: Call = {};
  promise.then(
    (result) => {
      call.result = result;
    },
    (error) => {
      call.error = error;
    },
  );
  await settle();
  assert.ok(popups.at(-1)?.url, 'the popup shows the request');
  return call;
};

const connect = (client: BeamClient) =>
  track(client.connectUserToGame(ENTITY_ID));

const answer = async (
  messageType: string,
  popup = popups.at(-1),
  payload: object = { address: ADDRESS },
) => {
  for (const listener of [...listeners]) {
    listener({
      origin: AUTH_URL,
      source: popup?.window,
      data: {
        eventType: 'beam_sdk_event',
        messageType,
        payload,
      },
    });
  }
  await settle();
};

const wait = async (ms: number) => {
  mock.timers.tick(ms);
  await settle();
};
const waitOneSecond = () => wait(1000);

const closePopupWindow = () => {
  const popup = popups.at(-1);
  assert.ok(popup);
  popup.closed = true;
};

/** The SDK sees this within a second, and then waits half a second for an answer */
const closeByPlayer = async () => {
  closePopupWindow();
  await wait(1000);
  await wait(500);
};

const assertNothingLeft = () => {
  assert.equal(timers.size, 0, 'no timer is left');
  assert.equal(listeners.size, 0, 'no message listener is left');
};

test('connectUserToGame returns the address when the player confirms', async () => {
  const call = await connect(createClient());
  await answer('request_connection_confirmed');

  assert.deepEqual(call, { result: { address: ADDRESS } });
});

test('connectUserToGame gives an error when the player closes the popup', async () => {
  const call = await connect(createClient());
  await closeByPlayer();

  assert.equal(call.error?.message, 'Unable to confirm connection request');
});

const endings: Record<string, (client: BeamClient) => Promise<void>> = {
  'the player confirms': () => answer('request_connection_confirmed'),
  'the player rejects': () => answer('request_message_signature_rejected'),
  'the request fails': () => answer('request_message_signature_error'),
  'the message is not supported': () => answer('something_else'),
  'the player closes the popup': closeByPlayer,
  'the player closes the overlay': async () => {
    clickCloseOnOverlay();
    await waitOneSecond();
  },
  'the app closes the popup': async (client) => {
    client.closePopup();
    await waitOneSecond();
  },
};

for (const [ending, end] of Object.entries(endings)) {
  test(`the next call can end after a call where ${ending}`, async () => {
    const client = createClient();

    const first = await connect(client);
    await end(client);
    assert.ok(first.result || first.error, 'the first call has ended');
    const left = timers.size + listeners.size;

    const second = await connect(client);
    await closeByPlayer();
    assert.ok(second.result || second.error, 'the second call has ended');
    assert.equal(left, 0, 'the first call leaves no timer or listener');
    assertNothingLeft();
  });
}

test('nothing is left when the overlay is closed before the popup shows the request', async () => {
  const { adapter } = AXIOS_INSTANCE.defaults;
  AXIOS_INSTANCE.defaults.adapter = async (config: any) => {
    clickCloseOnOverlay();
    return (adapter as any)(config);
  };

  await assert.rejects(
    createSessionManager().connect(ChainId.BEAM_TESTNET, 'message'),
    /Failed to get address/,
  );
  assert.equal(popups.length, 1);
  assertNothingLeft();
});

test('a call that ends late does not close the popup of the next call', async () => {
  const client = createClient();

  const first = await connect(client);
  client.closePopup();
  const second = await connect(client);
  await waitOneSecond();

  assert.ok(first.error, 'the first call has ended');
  assert.equal(popups.at(-1)?.closed, false);

  await answer('request_connection_confirmed');
  assert.deepEqual(second, { result: { address: ADDRESS } });
  assertNothingLeft();
});

for (const afterEarlierPopup of [false, true]) {
  const suffix = afterEarlierPopup ? ' after an earlier popup' : '';

  const start = async () => {
    const client = createClient();
    if (afterEarlierPopup) {
      await connect(client);
      await answer('request_connection_confirmed');
    }
    return connect(client);
  };

  test(`an answer just before the popup closes counts${suffix}`, async () => {
    const call = await start();
    await answer('request_connection_confirmed');
    closePopupWindow();
    await wait(1000);
    await wait(500);

    assert.deepEqual(call, { result: { address: ADDRESS } });
    assertNothingLeft();
  });

  test(`an answer just after the popup is seen closed counts${suffix}`, async () => {
    const call = await start();
    closePopupWindow();
    await wait(1000);
    await wait(499);
    assert.deepEqual(call, {}, 'the call still waits');
    await answer('request_connection_confirmed');

    assert.deepEqual(call, { result: { address: ADDRESS } });
    assertNothingLeft();
  });

  test(`a popup that closes without an answer gives an error${suffix}`, async () => {
    const call = await start();
    await closeByPlayer();

    assert.equal(call.error?.message, 'Unable to confirm connection request');
    assertNothingLeft();
  });
}

test('a late answer does not reach the next call', async () => {
  const client = createClient();

  const first = await connect(client);
  const firstPopup = popups.at(-1);
  await closeByPlayer();
  assert.ok(first.error, 'the first call has ended');

  const second = await connect(client);
  await answer('request_connection_confirmed', firstPopup);
  assert.deepEqual(second, {}, 'the second call still waits');

  await answer('request_connection_confirmed');
  assert.deepEqual(second, { result: { address: ADDRESS } });
  assertNothingLeft();
});

test('an answer after the wait is ignored', async () => {
  const call = await connect(createClient());
  await closeByPlayer();
  assert.ok(call.error, 'the call has ended');
  assertNothingLeft();

  await answer('request_connection_confirmed');
  assert.equal(call.result, undefined);
  assert.equal(call.error.message, 'Unable to confirm connection request');
});

test('closePopup ends a call that waits for a late answer', async () => {
  const client = createClient();
  const call = await connect(client);
  closePopupWindow();
  await wait(1000);
  client.closePopup();
  await wait(500);

  assert.equal(call.error?.message, 'Unable to confirm connection request');
  assert.equal(overlaysShown, 0);
  assertNothingLeft();
});

test('a call ends when "Try again" is blocked and the overlay is closed', async () => {
  const call = await connect(createClient());
  popupsBlocked = true;
  clickTryAgain();
  await wait(1000);
  await wait(1000);
  assert.deepEqual(call, {}, 'the player can still try again');

  clickCloseOnOverlay();
  await waitOneSecond();
  assert.equal(call.error?.message, 'Unable to confirm connection request');
  assertNothingLeft();
});

test('"Try again" still works after it was blocked', async () => {
  const call = await connect(createClient());
  popupsBlocked = true;
  clickTryAgain();
  await waitOneSecond();
  popupsBlocked = false;
  clickTryAgain();
  assert.equal(popups.length, 2);
  await answer('request_connection_confirmed');

  assert.deepEqual(call, { result: { address: ADDRESS } });
  assertNothingLeft();
});

for (const delay of [0, 1000]) {
  const moment = delay ? 'while the first waits for a late answer' : 'at once';

  /** Starts a second call after the first popup has closed */
  const startSecond = async () => {
    const client = createClient();
    const first = await connect(client);
    const firstPopup = popups.at(-1);
    closePopupWindow();
    if (delay) await wait(delay);
    const second = await connect(client);

    assert.equal(popups.length, 2, 'the second call has its own popup');
    assert.equal(overlaysShown, 1, 'the first overlay is gone');
    return { first, firstPopup, second };
  };

  test(`a second call ${moment} opens a new popup`, async () => {
    const { first, second } = await startSecond();
    await wait(1000);
    assert.ok(first.error, 'the first call has ended');
    assert.equal(popups.at(-1)?.closed, false);

    await answer('request_connection_confirmed');
    assert.deepEqual(second, { result: { address: ADDRESS } });
    assertNothingLeft();
  });

  test(`a second call ${moment} does not take the late answer of the first`, async () => {
    const { first, firstPopup, second } = await startSecond();
    await answer('request_connection_confirmed', firstPopup);
    assert.deepEqual(first, { result: { address: ADDRESS } });
    assert.deepEqual(second, {}, 'the second call still waits');
    assert.equal(popups.at(-1)?.closed, false);

    await answer('request_connection_confirmed');
    assert.deepEqual(second, { result: { address: ADDRESS } });
    assertNothingLeft();
  });
}

test('calls that share a popup both get its answer', async () => {
  const client = createClient();

  const first = await connect(client);
  const second = await connect(client);
  assert.equal(popups.length, 1);
  await answer('request_connection_confirmed');

  assert.deepEqual(first, { result: { address: ADDRESS } });
  assert.deepEqual(second, { result: { address: ADDRESS } });
  assertNothingLeft();
});

const key = generatePrivateKey();
const account = privateKeyToAccount(key);
const session = {
  isActive: true,
  startTime: '2000-01-01T00:00:00.000Z',
  endTime: '2999-01-01T00:00:00.000Z',
  sessionAddress: account.address,
};
const chainId = ChainId.BEAM_TESTNET;

/** connectUserToGame is tested above, these are the other calls that use the popup */
const otherCalls: {
  name: string;
  message: string;
  start: (manager: SessionManager) => Promise<unknown>;
}[] = [
  {
    name: 'connecting a wallet',
    message: 'request_message_signature_confirmed',
    start: (manager) => manager.connect(chainId, 'message'),
  },
  {
    name: 'createSession',
    message: 'request_session_confirmed',
    start: (manager) => manager.createSession(ENTITY_ID, chainId),
  },
  {
    name: 'revokeSession',
    message: 'sign_operation_confirmed',
    start: (manager) => {
      window.localStorage.setItem(StorageKey.SESSION, JSON.stringify(session));
      return manager.revokeSession(ENTITY_ID, chainId);
    },
  },
  {
    name: 'signOperation',
    message: 'sign_operation_confirmed',
    start: (manager) =>
      manager.signOperation(ENTITY_ID, 'my-operation', chainId, true),
  },
  {
    name: 'signing a message',
    message: 'sign_operation_confirmed',
    start: (manager) => manager.signMessageOrData(chainId, ADDRESS, 'message'),
  },
  {
    name: 'sending a transaction',
    message: 'sign_operation_confirmed',
    start: (manager) =>
      manager.sendTransaction(ADDRESS, chainId, true, {
        contractAddress: ADDRESS,
        functionName: 'mint',
      } as any),
  },
];

for (const { name, message, start } of otherCalls) {
  const startCall = async () => {
    window.localStorage.setItem(StorageKey.SIGNING_KEY, JSON.stringify(key));
    return track(start(createSessionManager()));
  };

  test(`${name}: an answer just after the popup is seen closed counts`, async () => {
    let confirmed = false;
    AXIOS_INSTANCE.defaults.adapter = async (config: any) => {
      let data: unknown = {
        id: 'my-operation',
        status: 'Executed',
        url: `${AUTH_URL}/operation/my-operation`,
        actions: [{ id: 'my-action', signature: { signature: '0x01' } }],
      };
      if (config.url.endsWith('/active')) {
        // The new session has a new key
        const key = JSON.parse(
          window.localStorage.getItem(StorageKey.SIGNING_KEY)!,
        );
        const sessionAddress = privateKeyToAccount(key).address;
        data = confirmed ? { ...session, sessionAddress } : null;
      }
      return { data, status: 200, statusText: 'OK', headers: {}, config };
    };

    const call = await startCall();
    closePopupWindow();
    await wait(1000);
    confirmed = true;
    await answer(message, popups.at(-1), {
      address: ADDRESS,
      ownerAddress: account.address,
      signature: await account.signMessage({ message: 'message' }),
    });
    await wait(500);

    assert.equal(call.error, undefined);
    assert.ok(call.result, 'the call has a result');
    assertNothingLeft();
  });
}
