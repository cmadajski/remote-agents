package dev.relay.app

import android.content.Context

// Release builds neither request VPN state access nor include the cleartext transport.
internal fun deviceApi(@Suppress("UNUSED_PARAMETER") context: Context, credentials: Credentials): RelayApi {
    require(credentials.origin.isHttps)
    return RelayApi(credentials, transport)
}
