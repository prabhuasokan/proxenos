// The phone side of Proxenos: whatever carries texts between you and the coordinator.

export type Inbound = {
  id: string;
  text: string;
  replyToId?: string; // set when the text quotes one of Proxenos's messages
  voice?: boolean; // the text is the transcript of a voice note
};

export type InboundHandler = (msg: Inbound) => void | Promise<void>;

export interface Phone {
  /** Sends a text and resolves to its message id. */
  send(text: string): Promise<string>;
  /** Sends an image file and resolves to its message id. */
  sendImage(path: string, caption?: string): Promise<string>;
  /** Shows or hides the "…" typing bubble in the owner's thread. Best effort. */
  typing(on: boolean): Promise<void>;
  /** Registers the handler for texts from the owner. Only one handler is kept. */
  onMessage(handler: InboundHandler): void;
  close(): Promise<void>;
}
