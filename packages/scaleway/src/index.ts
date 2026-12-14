export { fakeProviderAllowed, fakeProviderInProduction } from "./fakeGate.js";
export { handleFake, emptyFakeState, fakeAuthOk, FAKE_LIMITS, FAKE_PROJECT, FAKE_ZONES, type FakeState, type FakeReply } from "./fake.js";
export { createScalewayClient, ScalewayError, ScalewayOutcomeUnknownError, NotHourlyOffer, CLIENT_VERSION, CREATE_TAG, type ScalewayClient, type ScalewayCode, type ScalewayOptions, type CreateServerInput } from "./client.js";
export { moneyToDecimal, mulDecimal, parseMoney } from "./parse.js";
export type { Money, Offer, Os, Server, ServerIp, ServerStatus, InstallStatus, SshKey, Stock } from "./parse.js";
export { createScalewayProvider, toMachineProviderError, stateOf, SCALEWAY_CAPABILITIES, type ScalewayCapabilities, type ScalewayMachineProvider, type ScalewayProviderConfig, type ScalewayQuote } from "./provider.js";
export { createScalewayCredentialProbe, MANAGED_TAG, ACCOUNT_TAG_PREFIX, PROBE_ZONE, COUNT_ZONES, type ScalewayCredentialProbe, type ScalewayProbeResult } from "./probe.js";
