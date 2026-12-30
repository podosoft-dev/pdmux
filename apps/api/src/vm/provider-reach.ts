import { egressFetch, type Fetch } from "../http-connections/egress-fetch";
import { createEgressSender, type EgressSender } from "../http-connections/http-egress";

/** The code of the refusal, which a reconcile leaves on the provider. */
export const ADDRESS_PRIVATE = "VM_PROVIDER_ADDRESS_PRIVATE";

/** The catalogue of a large cluster is some megabytes. */
const ANSWER_BYTES = 16 * 1024 * 1024;

/**
 * Whether the providers of a scope may be inside the server's network. A request to one starts from the server, so what
 * is there is for whoever runs the server: a server administrator. The providers of an organization are only theirs to
 * change (`assertCanManageFleet`); everybody may add one to a scope of their own.
 */
export async function scopeReachesInside(organizationId: string, isServerAdmin: (userId: string) => Promise<boolean>): Promise<boolean> {
  const own = /^personal:(.*)$/s.exec(organizationId);
  return own ? isServerAdmin(own[1] ?? "") : true;
}

/**
 * `fetch` for a provider: anywhere when it may reach inside, else to public addresses only, the ones that were checked.
 *
 * ⚠ ASKED FOR EACH REQUEST, NOT WHEN THE PROVIDER IS SAVED. A name may answer an address inside later, and a person may
 * stop being an administrator; the reconcile goes on calling what is stored.
 */
export function fetchWithin(mayReachInside: () => Promise<boolean>, send: EgressSender = createEgressSender()): Fetch {
  const outside = egressFetch(send, { maxBytes: ANSWER_BYTES });
  return async (input, init) => ((await mayReachInside()) ? fetch(input, init) : outside(input, init));
}
