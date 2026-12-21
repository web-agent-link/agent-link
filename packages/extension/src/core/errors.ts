import type { ErrorCode } from '@web-agent-link/protocol';

export interface ErrorBanner {
  severity: 'warn' | 'err';
  title: string;
  detail: string;
  retryable: boolean;
}

export function formatHostErrorBanner(
  code: ErrorCode | 'HOST_MISSING' | 'PROTOCOL_MISMATCH' | string,
  detail?: string | null,
): ErrorBanner {
  switch (code) {
    case 'HOST_MISSING':
      return {
        severity: 'warn',
        title: 'Helper Not Installed',
        detail:
          detail ||
          'Install or register the AgentLink native helper on this PC, then click Retry.',
        retryable: true,
      };
    case 'PROTOCOL_MISMATCH':
      return {
        severity: 'err',
        title: 'Update Required',
        detail:
          detail ||
          'Your AgentLink helper uses an incompatible protocol version. Update the helper or extension and click Retry.',
        retryable: false,
      };
    case 'TIMEOUT':
      return {
        severity: 'warn',
        title: 'Request Timed Out',
        detail: detail || 'The local agent host did not respond in time. Retry when ready.',
        retryable: true,
      };
    case 'DISCONNECTED':
      return {
        severity: 'warn',
        title: 'Host Disconnected',
        detail: detail || 'Connection to the local agent host closed. Click Retry to reconnect.',
        retryable: true,
      };
    default:
      return {
        severity: 'err',
        title: 'Agent Error',
        detail: detail || 'An unexpected error occurred communicating with the local agent.',
        retryable: true,
      };
  }
}
