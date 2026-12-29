import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
import { BeamClient, ChainId } from '../src';
import { AXIOS_INSTANCE } from '../src/lib/api/beam-axios-client';

const ENTITY_ID = 'my-entity';
const AUTH_URL = 'https://identity.preview.onbeam.com';
const ADDRESS = `0x${'11'.repeat(20)}`;

type Popup = { closed: boolean; url?: string };

let popups: Popup[];
let listeners: Set<(event: any) => void>;
let timers: Set<unknown>;
let clickCloseOnOverlay: () => void;

beforeEach(() => {
  popups = [];
  listeners = new Set();
  timers = new Set();

  mock.timers.reset();
  mock.timers.enable({ apis: ['setInterval'] });

  // Keep track of the timers that are still running
  const { setInterval, clearInterval } = globalThis;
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
        ? (id: string) => (id === 'beam-overlay-close' ? closeButton : anything)
        : anything,
    set: () => true,
    apply: () => anything,
  });
  const closeButton = {
    addEventListener: (_: string, listener: () => void) => {
      clickCloseOnOverlay = listener;
    },
  };

  const stored = new Map<string, string>();

  Object.assign(globalThis, {
    document: anything,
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
        const popup: Popup = { closed: false };
        popups.push(popup);
        return {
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

const createClient = () =>
  new BeamClient({
    chains: [
      { id: ChainId.BEAM_TESTNET, publishableKey: 'test', isPreview: true },
    ],
    chainId: ChainId.BEAM_TESTNET,
  });

/** Lets the promises of the SDK continue */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Starts a call and waits until its popup shows the request */
const connect = async (client: BeamClient) => {
  const call: { result?: unknown; error?: Error } = {};
  client.connectUserToGame(ENTITY_ID).then(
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

const answer = async (messageType: string) => {
  for (const listener of [...listeners]) {
    listener({
      origin: AUTH_URL,
      data: {
        eventType: 'beam_sdk_event',
        messageType,
        payload: { address: ADDRESS },
      },
    });
  }
  await settle();
};

const waitOneSecond = async () => {
  mock.timers.tick(1000);
  await settle();
};

const closeByPlayer = async () => {
  const popup = popups.at(-1);
  assert.ok(popup);
  popup.closed = true;
  await waitOneSecond();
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
    createClient()
      .connectProvider({ announceProvider: false })
      .request({ method: 'eth_requestAccounts' }),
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
