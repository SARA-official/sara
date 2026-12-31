/**
 * The gateway's internal-route guard now lives in `../internal-service/guard` (TD-046 S2), shared
 * with the plugin runner's internal routes. Re-exported so the gateway's imports are unchanged.
 */
export {
  admitsInternalGatewayRequest,
  checkServiceCredential,
  hasForwardingHeader,
  isForwardingHeaderName,
  isLoopbackPeer,
  type ServiceCredentialDecision,
} from '../internal-service/guard'
