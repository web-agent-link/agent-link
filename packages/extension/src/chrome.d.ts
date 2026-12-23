declare namespace chrome {
  namespace runtime {
    interface Port {
      name: string;
      sender?: MessageSender;
      onMessage: { addListener(cb: (msg: unknown) => void): void };
      onDisconnect: { addListener(cb: () => void): void };
      postMessage(msg: unknown): void;
      disconnect(): void;
    }
    interface MessageSender {
      tab?: { id?: number; url?: string };
      origin?: string;
      url?: string;
    }
    const lastError: { message?: string } | undefined;
    function connect(connectInfo?: { name?: string }): Port;
    function connectNative(application: string): Port;
    function sendMessage(message: unknown, callback?: (response: unknown) => void): void;
    const onConnect: { addListener(cb: (port: Port) => void): void };
    const onMessage: {
      addListener(
        cb: (
          message: unknown,
          sender: MessageSender,
          sendResponse: (response: unknown) => void,
        ) => boolean | void,
      ): void;
    };
    const onStartup: { addListener(cb: () => void): void };
    const onInstalled: { addListener(cb: () => void): void };
    function getURL(path: string): string;
  }

  namespace storage {
    interface LocalStorageArea {
      get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      setAccessLevel?(accessOptions: { accessLevel: 'TRUSTED_CONTEXTS' | 'TRUSTED_AND_UNTRUSTED_CONTEXTS' }): Promise<void>;
    }
    const local: LocalStorageArea;
  }

  namespace tabs {
    interface Tab {
      id?: number;
      url?: string;
    }
    function query(queryInfo: { active?: boolean; currentWindow?: boolean }): Promise<Tab[]>;
  }

  namespace windows {
    function create(createData: {
      url?: string;
      type?: 'normal' | 'popup' | 'panel';
      width?: number;
      height?: number;
      focused?: boolean;
    }): Promise<{ id?: number }>;
    const onRemoved: { addListener(cb: (windowId: number) => void): void };
  }

}
