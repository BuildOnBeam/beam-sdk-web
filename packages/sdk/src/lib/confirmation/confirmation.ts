import { BeamConfiguration } from '../config';
import Overlay from '../overlay';
import { openPopupCenter } from './popup';
import {
  BEAM_EVENT_TYPE,
  ConfirmationResult,
  ReceiveMessage,
  RequestConnectionResult,
  RequestSignatureResult,
} from './types';

const CONFIRMATION_WINDOW_TITLE = 'Confirm this transaction';
const CONFIRMATION_WINDOW_HEIGHT = 720;
const CONFIRMATION_WINDOW_WIDTH = 640;
const CONFIRMATION_WINDOW_CLOSED_POLLING_DURATION = 1000;

/**
 * The popup sends its answer and closes itself right after that. The page can see that it's closed
 * before the answer arrives, so we wait for an answer that is still on its way. This takes a few
 * milliseconds, the rest is margin for slow devices.
 */
const CONFIRMATION_MESSAGE_GRACE_DURATION = 500;

export const CONFIRMATION_IFRAME_ID = 'beam-confirm';
export const CONFIRMATION_IFRAME_STYLE =
  'display: none; position: absolute;width:0px;height:0px;border:0;';

type MessageHandler = (arg0: MessageEvent) => void;

export default class ConfirmationScreen {
  private config: BeamConfiguration;

  private confirmationWindow: Window | undefined;

  private popupOptions: { width: number; height: number } | undefined;

  private overlay: Overlay | undefined;

  /** Popups that were closed and then replaced by the popup of a later call */
  private replacedPopups = new WeakMap<Overlay, Window>();

  /** The timer of each call that is waiting for the popup */
  private timers = new Map<MessageHandler, ReturnType<typeof setInterval>>();

  constructor(config: BeamConfiguration) {
    this.config = config;
  }

  requestConnection(
    url: string,
  ): Promise<
    RequestSignatureResult | RequestConnectionResult | ConfirmationResult
  > {
    return new Promise((resolve, reject) => {
      const { overlay } = this;

      const messageHandler = ({ data, origin, source }: MessageEvent) => {
        if (
          origin !== this.config.getChainConfig().authUrl ||
          data.eventType !== BEAM_EVENT_TYPE ||
          this.isFromOtherPopup(source, overlay)
        ) {
          return;
        }

        this.stopWaiting(messageHandler);

        switch (data.messageType as ReceiveMessage) {
          case ReceiveMessage.REQUEST_CONNECTION_CONFIRMED: {
            this.closeWindow(overlay);
            const { address } = data.payload;
            resolve({ address });
            break;
          }
          case ReceiveMessage.REQUEST_MESSAGE_SIGNATURE_CONFIRMED: {
            this.closeWindow(overlay);
            const { signature, address, ownerAddress } = data.payload;
            resolve({ signature, address, ownerAddress });
            break;
          }
          case ReceiveMessage.REQUEST_MESSAGE_SIGNATURE_ERROR: {
            this.closeWindow(overlay);
            reject(new Error('Error during connection request'));
            break;
          }
          case ReceiveMessage.REQUEST_MESSAGE_SIGNATURE_REJECTED: {
            this.closeWindow(overlay);
            reject(new Error('User rejected connection request'));
            break;
          }
          default:
            this.closeWindow(overlay);
            reject(new Error('Unsupported message type'));
        }
      };
      window.addEventListener('message', messageHandler);
      this.showConfirmationScreen(url, messageHandler, resolve);
    });
  }

  requestSession(url: string): Promise<ConfirmationResult> {
    return new Promise((resolve, reject) => {
      const { overlay } = this;

      const messageHandler = ({ data, origin, source }: MessageEvent) => {
        if (
          origin !== this.config.getChainConfig().authUrl ||
          data.eventType !== BEAM_EVENT_TYPE ||
          this.isFromOtherPopup(source, overlay)
        ) {
          return;
        }

        this.stopWaiting(messageHandler);

        switch (data.messageType as ReceiveMessage) {
          case ReceiveMessage.REQUEST_SESSION_CONFIRMED: {
            this.closeWindow(overlay);
            resolve({ confirmed: true });
            break;
          }
          case ReceiveMessage.REQUEST_SESSION_ERROR: {
            this.closeWindow(overlay);
            reject(new Error('Error during session request confirmation'));
            break;
          }
          case ReceiveMessage.REQUEST_SESSION_REJECTED: {
            this.closeWindow(overlay);
            reject(new Error('User rejected session request'));
            break;
          }
          default:
            this.closeWindow(overlay);
            reject(new Error('Unsupported message type'));
        }
      };
      window.addEventListener('message', messageHandler);
      this.showConfirmationScreen(url, messageHandler, resolve);
    });
  }

  signOperation(url: string): Promise<ConfirmationResult> {
    return new Promise((resolve, reject) => {
      const { overlay } = this;

      const messageHandler = ({ data, origin, source }: MessageEvent) => {
        if (
          origin !== this.config.getChainConfig().authUrl ||
          data.eventType !== BEAM_EVENT_TYPE ||
          this.isFromOtherPopup(source, overlay)
        ) {
          return;
        }

        this.stopWaiting(messageHandler);

        switch (data.messageType as ReceiveMessage) {
          case ReceiveMessage.SIGN_OPERATION_CONFIRMED: {
            this.closeWindow(overlay);
            resolve({ confirmed: true });
            break;
          }
          case ReceiveMessage.SIGN_OPERATION_ERROR: {
            this.closeWindow(overlay);
            reject(new Error('Error during operation signing'));
            break;
          }
          case ReceiveMessage.SIGN_OPERATION_REJECTED: {
            this.closeWindow(overlay);
            reject(new Error('User rejected operation signing'));
            break;
          }
          default:
            this.closeWindow(overlay);
            reject(new Error('Unsupported message type'));
        }
      };
      window.addEventListener('message', messageHandler);
      this.showConfirmationScreen(url, messageHandler, resolve);
    });
  }

  /**
   * Opens the popup and returns its overlay, which identifies the popup in closeWindow
   */
  loading(popupOptions?: { width: number; height: number }) {
    // Do not recreate the popup if it already exists
    if (
      this.overlay &&
      this.confirmationWindow &&
      !this.confirmationWindow.closed
    ) {
      return this.overlay;
    }

    if (this.overlay) {
      // An earlier call can still wait for the answer of the popup that we replace
      if (this.confirmationWindow) {
        this.replacedPopups.set(this.overlay, this.confirmationWindow);
      }
      this.overlay.remove();
      this.confirmationWindow = undefined;
    }

    this.popupOptions = popupOptions;

    const url = `${this.config.getChainConfig().authUrl}/loading`;

    const popupOverlayOptions = {
      disableGenericPopupOverlay: false,
      disableBlockedPopupOverlay: false,
    };

    try {
      this.confirmationWindow = openPopupCenter({
        url,
        title: CONFIRMATION_WINDOW_TITLE,
        width: popupOptions?.width || CONFIRMATION_WINDOW_WIDTH,
        height: popupOptions?.height || CONFIRMATION_WINDOW_HEIGHT,
      });
      this.overlay = new Overlay(popupOverlayOptions);
    } catch {
      // If an error is thrown here then the popup is blocked
      this.overlay = new Overlay(popupOverlayOptions, true);
    }

    this.overlay.append(
      () => {
        try {
          this.confirmationWindow?.close();
          this.confirmationWindow = openPopupCenter({
            url,
            title: CONFIRMATION_WINDOW_TITLE,
            width: this.popupOptions?.width || CONFIRMATION_WINDOW_WIDTH,
            height: this.popupOptions?.height || CONFIRMATION_WINDOW_HEIGHT,
          });
        } catch {
          /* Empty */
        }
      },
      () => {
        this.closeWindow();
      },
    );

    return this.overlay;
  }

  /**
   * Closes the popup. With an overlay, it only closes the popup of that overlay,
   * and not one that was opened later.
   */
  closeWindow(overlay = this.overlay) {
    if (overlay !== this.overlay) return;

    this.confirmationWindow?.close();
    this.confirmationWindow = undefined;
    this.overlay?.remove();
    this.overlay = undefined;
  }

  showConfirmationScreen(
    href: string,
    messageHandler: MessageHandler,
    resolve: Function,
  ) {
    // If popup blocked, the confirmation window will not exist
    if (this.confirmationWindow) {
      this.confirmationWindow.location.href = href;
    }

    // This indicates the user closed the overlay so the transaction should be rejected
    if (!this.overlay) {
      this.stopWaiting(messageHandler);
      resolve({ confirmed: false });
      return;
    }

    const { overlay } = this;

    const endAsClosed = () => {
      this.stopWaiting(messageHandler);
      resolve({ confirmed: false });

      // Another call can already have opened a new popup
      if (this.overlay === overlay) this.confirmationWindow = undefined;
    };

    // https://stackoverflow.com/questions/9388380/capture-the-close-event-of-popup-window-in-javascript/48240128#48240128
    const timerCallback = () => {
      // The overlay is removed when the popup is closed from this page
      const isCurrentPopup = this.overlay === overlay;

      if (!isCurrentPopup) {
        endAsClosed();
      } else if (this.confirmationWindow?.closed) {
        clearInterval(this.timers.get(messageHandler));
        this.timers.set(
          messageHandler,
          setTimeout(endAsClosed, CONFIRMATION_MESSAGE_GRACE_DURATION),
        );
      }
    };
    this.startTimer(messageHandler, timerCallback);

    overlay.update(() => {
      return this.recreateConfirmationWindow(
        href,
        messageHandler,
        timerCallback,
      );
    });
  }

  /** An answer from the popup of another call is not meant for this one */
  private isFromOtherPopup(
    source: MessageEvent['source'],
    overlay: Overlay | undefined,
  ) {
    const popup =
      this.overlay === overlay
        ? this.confirmationWindow
        : overlay && this.replacedPopups.get(overlay);

    if (!source || source === popup) return false;

    return (
      source === this.confirmationWindow ||
      (!!popup && (source as Window).closed)
    );
  }

  private startTimer(messageHandler: MessageHandler, callback: () => void) {
    this.timers.set(
      messageHandler,
      setInterval(callback, CONFIRMATION_WINDOW_CLOSED_POLLING_DURATION),
    );
  }

  private stopWaiting(messageHandler: MessageHandler) {
    clearInterval(this.timers.get(messageHandler));
    this.timers.delete(messageHandler);
    window.removeEventListener('message', messageHandler);
  }

  private recreateConfirmationWindow(
    href: string,
    messageHandler: MessageHandler,
    timerCallback: () => void,
  ) {
    try {
      // Clears and recreates the timer to ensure when the confirmation window
      // is closed and recreated the transaction is not rejected.
      clearInterval(this.timers.get(messageHandler));
      this.confirmationWindow?.close();
      this.confirmationWindow = undefined;
      this.confirmationWindow = openPopupCenter({
        url: href,
        title: CONFIRMATION_WINDOW_TITLE,
        width: this.popupOptions?.width || CONFIRMATION_WINDOW_WIDTH,
        height: this.popupOptions?.height || CONFIRMATION_WINDOW_HEIGHT,
      });
    } catch {
      // The popup is blocked, the player can try again or close the overlay
    }

    this.startTimer(messageHandler, timerCallback);
  }
}
