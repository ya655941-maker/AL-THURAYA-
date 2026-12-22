export type NativeBiometricBridge = {
  isAvailable: () => boolean;
  authenticate: () => void;
};

declare global {
  interface Window {
    ThurayaBiometric?: NativeBiometricBridge;
    __thurayaResolveBiometric?: (success: boolean) => void;
  }
}

export function hasNativeBiometric(): boolean {
  try {
    return Boolean(window.ThurayaBiometric?.isAvailable());
  } catch {
    return false;
  }
}

export function authenticateNativeBiometric(): Promise<boolean> {
  return new Promise((resolve) => {
    const bridge = window.ThurayaBiometric;
    if (!bridge || !hasNativeBiometric()) {
      resolve(false);
      return;
    }

    let settled = false;
    const finish = (success: boolean) => {
      if (settled) return;
      settled = true;
      window.__thurayaResolveBiometric = undefined;
      resolve(success);
    };

    window.__thurayaResolveBiometric = finish;
    try {
      bridge.authenticate();
      window.setTimeout(() => finish(false), 65000);
    } catch {
      finish(false);
    }
  });
}
