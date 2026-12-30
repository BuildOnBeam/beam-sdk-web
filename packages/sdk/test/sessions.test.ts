import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
import type { AxiosRequestConfig } from 'axios';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { BeamClient, ChainId } from '../src';
import { AXIOS_INSTANCE } from '../src/lib/api/beam-axios-client';
import { StorageKey } from '../src/lib/storage';

const ENTITY_ID = 'my-entity';
const OPERATION_ID = 'my-operation';
const AUTH_URL = 'https://identity.preview.onbeam.com';

const key = generatePrivateKey();
const sessionAddress = privateKeyToAccount(key).address;
const session = {
  id: 'my-session',
  isActive: true,
  startTime: '2000-01-01T00:00:00.000Z',
  endTime: '2999-01-01T00:00:00.000Z',
  sessionAddress,
};
const operation = {
  id: OPERATION_ID,
  status: 'Executed',
  url: `${AUTH_URL}/operation/${OPERATION_ID}`,
  actions: [{ id: 'my-action', signature: { hash: `0x${'11'.repeat(32)}` } }],
};

/** Accepts any property access or call, so the overlay can render nothing */
const anything: any = new Proxy(() => {}, {
  get: () => anything,
  set: () => true,
  apply: () => anything,
});

let stored: Map<string, string>;
let requests: { method?: string; url?: string; data?: any }[];
let popupsOpened: number;
/** What the user does in the popup */
let popupAnswer: string;
let revokeStatus: number;

beforeEach(() => {
  stored = new Map([
    [StorageKey.SIGNING_KEY, JSON.stringify(key)],
    [StorageKey.SESSION, JSON.stringify(session)],
  ]);
  requests = [];
  popupsOpened = 0;
  popupAnswer = 'sign_operation_confirmed';
  revokeStatus = 200;

  const listeners = new Set<(event: any) => void>();
  const answer = () =>
    queueMicrotask(() => {
      for (const listener of listeners) {
        listener({
          origin: AUTH_URL,
          data: { eventType: 'beam_sdk_event', messageType: popupAnswer },
        });
      }
    });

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
        popupsOpened++;
        return {
          closed: false,
          focus() {},
          close() {},
          location: {
            set href(_url: string) {
              answer();
            },
          },
        };
      },
    },
  });

  // The popup is polled with an interval, which would keep the test running
  mock.timers.reset();
  mock.timers.enable({ apis: ['setInterval'] });

  AXIOS_INSTANCE.defaults.adapter = async (config: any) => {
    const { method, url, data }: AxiosRequestConfig = config;
    requests.push({ method, url, data: data && JSON.parse(data) });

    if (url?.endsWith('/revoke') && revokeStatus !== 200) {
      throw new Error(`Request failed with status ${revokeStatus}`);
    }

    return {
      data:
        url?.includes('/sessions/') && method === 'get' ? session : operation,
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    };
  };
});

const createClient = () =>
  new BeamClient({
    chains: [
      { id: ChainId.BEAM_TESTNET, publishableKey: 'test', isPreview: true },
    ],
    chainId: ChainId.BEAM_TESTNET,
  });

const assertSessionKept = () => {
  assert.equal(stored.get(StorageKey.SIGNING_KEY), JSON.stringify(key));
  assert.equal(stored.get(StorageKey.SESSION), JSON.stringify(session));
};

test('signOperation uses the entity for the session and the operation id for the operation', async () => {
  stored.delete(StorageKey.SESSION);

  await createClient().signOperation(ENTITY_ID, OPERATION_ID);

  assert.deepEqual(
    requests.map(({ method, url }) => `${method} ${url}`),
    [
      `get /v1/player/sessions/users/${ENTITY_ID}/${sessionAddress}/active`,
      `get /v1/player/operation/${OPERATION_ID}`,
      `patch /v1/player/operation/${OPERATION_ID}`,
      `get /v1/player/operation/${OPERATION_ID}`,
    ],
  );
});

test('revokeSession revokes the address of the active session', async () => {
  const client = createClient();
  client.openPopup();

  assert.equal(await client.revokeSession(ENTITY_ID), true);

  const revoke = requests.find(({ url }) => url?.endsWith('/revoke'));
  assert.equal(revoke?.data.address, sessionAddress);
  assert.equal(popupsOpened, 1);
  assert.equal(stored.size, 0);
});

test('revokeSession opens the popup by itself', async () => {
  assert.equal(await createClient().revokeSession(ENTITY_ID), true);
  assert.equal(popupsOpened, 1);
});

test('revokeSession keeps the session when the user rejects', async () => {
  popupAnswer = 'sign_operation_rejected';
  const client = createClient();
  client.openPopup();

  await assert.rejects(
    client.revokeSession(ENTITY_ID),
    /User rejected operation signing/,
  );
  assertSessionKept();
});

test('revokeSession keeps the session when the request fails', async () => {
  revokeStatus = 500;

  await assert.rejects(
    createClient().revokeSession(ENTITY_ID),
    /Failed to get operation to revoke session/,
  );
  assertSessionKept();
});
