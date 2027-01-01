// adminFetch includes the request path. Show only the Worker message on peer surfaces.
export function peerFailureReason(error: unknown): string {
  const fallback = "Could not verify the ticker. Refresh and retry.";
  if (!(error instanceof Error)) return fallback;
  const match = /^API .* failed: (\d+)(?: - (.*))?$/.exec(error.message);
  if (!match) return error.message || fallback;
  if (match[1] === "401") return "Sign in again to edit peer groups.";
  if (match[1] === "400" && match[2] === "Ticker not found.") {
    return "Ticker could not be verified. Check the symbol or retry later.";
  }
  return match[2] || fallback;
}

export async function assignPeerTickers(tickers: string[], add: (ticker: string) => Promise<unknown>) {
  const failedTickers: string[] = [];
  const errors: string[] = [];
  for (const ticker of tickers) {
    try {
      await add(ticker);
    } catch (error) {
      failedTickers.push(ticker);
      errors.push(`${ticker} - ${peerFailureReason(error)}`);
    }
  }
  return { added: tickers.length - failedTickers.length, failedTickers, errors };
}

export const peerRefreshWarning = "Changes saved. Refresh the page to see the latest memberships.";
