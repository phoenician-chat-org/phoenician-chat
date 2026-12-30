package chat.phoenician.engine

import android.app.Activity
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import android.security.keystore.KeyPermanentlyInvalidatedException
import javax.crypto.Mac

// Every credential takes the same path here; nothing may branch on what was typed (docs/DESIGN.md).
object ScreenLockAuth {
    enum class Failure { NOT_CONFIRMED, KEY_INVALIDATED, REFUSED }

    fun message(activity: Activity, failure: Failure): String = activity.getString(
        when (failure) {
            Failure.NOT_CONFIRMED -> R.string.screen_lock_not_confirmed
            Failure.KEY_INVALIDATED -> R.string.screen_lock_key_invalidated
            Failure.REFUSED -> R.string.hardware_error
        },
    )

    fun bind(
        activity: Activity,
        pins: List<ByteArray>,
        perUseAuth: Boolean,
        onBound: (List<ByteArray>) -> Unit,
        onFailure: (Failure) -> Unit,
    ) {
        val bound = ArrayList<ByteArray>()
        fun fail(failure: Failure) {
            bound.forEach { it.fill(0) }
            onFailure(failure)
        }
        fun bindNext() {
            if (bound.size == pins.size) {
                onBound(bound)
                return
            }
            val pin = pins[bound.size]
            if (perUseAuth) {
                authorisedMac(activity, { failure -> fail(failure) }) { mac ->
                    val hex = try {
                        HardwareKeys.bindPin(pin, mac)
                    } catch (_: Exception) {
                        null
                    }
                    if (hex == null) {
                        fail(Failure.REFUSED)
                    } else {
                        bound.add(hex)
                        bindNext()
                    }
                }
                return
            }
            val hex = try {
                HardwareKeys.bindPin(pin)
            } catch (_: Exception) {
                null
            }
            if (hex == null) {
                fail(Failure.REFUSED)
                return
            }
            bound.add(hex)
            bindNext()
        }
        bindNext()
    }

    fun bindUnder(
        activity: Activity,
        pins: List<ByteArray>,
        ids: BindingIds?,
        screenLock: Boolean,
        onBound: (BoundPins) -> Unit,
        onFailure: (Failure) -> Unit,
    ) {
        if (ids == null) {
            bind(activity, pins.filter { it.isNotEmpty() }, screenLock, { bound ->
                val each = bound.iterator()
                onBound(BoundPins(null, pins.map { if (it.isEmpty()) ByteArray(0) else each.next() }))
            }, onFailure)
            return
        }
        val typed = pins.filter { it.isNotEmpty() }
        val perPin = ArrayList<List<DeviceKeys.Bind>>()
        fun wipe() = perPin.forEach { results -> results.forEach { if (it is DeviceKeys.Bind.Bound) it.hex.fill(0) } }
        fun bindNext() {
            if (perPin.size < typed.size) {
                bindEach(activity, ids.ids, screenLock, typed[perPin.size], ids.newId, { results ->
                    perPin.add(results)
                    bindNext()
                }, { failure ->
                    wipe()
                    onFailure(failure)
                })
                return
            }
            val kept = ids.ids.indices.filter { j -> perPin.all { it[j] is DeviceKeys.Bind.Bound } }
            if (kept.isEmpty()) {
                wipe()
                return onFailure(Failure.KEY_INVALIDATED)
            }
            perPin.forEach { results -> results.forEachIndexed { j, it -> if (j !in kept && it is DeviceKeys.Bind.Bound) it.hex.fill(0) } }
            val each = perPin.iterator()
            val fields = pins.flatMap { pin ->
                if (pin.isEmpty()) kept.map { ByteArray(0) } else each.next().let { results -> kept.map { (results[it] as DeviceKeys.Bind.Bound).hex } }
            }
            onBound(BoundPins(kept.map { ids.ids[it] }, fields))
        }
        bindNext()
    }

    fun bindEach(
        activity: Activity,
        ids: List<Int>,
        legacyAuth: Boolean,
        pin: ByteArray,
        triedOnly: Int?,
        onBound: (List<DeviceKeys.Bind>) -> Unit,
        onFailure: (Failure) -> Unit,
    ) {
        val results = ArrayList<DeviceKeys.Bind>()
        fun fail(failure: Failure, next: () -> Unit) {
            if (ids[results.size] == triedOnly) {
                results.add(DeviceKeys.Bind.Skipped)
                return next()
            }
            results.forEach { if (it is DeviceKeys.Bind.Bound) it.hex.fill(0) }
            onFailure(failure)
        }
        fun bindNext() {
            if (results.size == ids.size) {
                onBound(results)
                return
            }
            val alias = DeviceKeys.bindingAlias(ids[results.size], legacyAuth)
            val needsAuth = try {
                DeviceKeys.bindingNeedsAuth(alias)
            } catch (_: KeyPermanentlyInvalidatedException) {
                results.add(DeviceKeys.Bind.Invalidated)
                return bindNext()
            } catch (_: Exception) {
                return fail(Failure.REFUSED) { bindNext() }
            }
            val bindWith = { mac: Mac ->
                val hex = try {
                    HardwareKeys.bindPin(pin, mac)
                } catch (_: Exception) {
                    null
                }
                if (hex == null) fail(Failure.REFUSED) { bindNext() } else {
                    results.add(DeviceKeys.Bind.Bound(hex))
                    bindNext()
                }
            }
            if (needsAuth) {
                authorisedMac(activity, { DeviceKeys.bindingMac(alias) }, { failure ->
                    if (failure == Failure.KEY_INVALIDATED) {
                        results.add(DeviceKeys.Bind.Invalidated)
                        bindNext()
                    } else {
                        fail(failure) { bindNext() }
                    }
                }, bindWith)
                return
            }
            val mac = try {
                DeviceKeys.bindingMac(alias)
            } catch (_: KeyPermanentlyInvalidatedException) {
                results.add(DeviceKeys.Bind.Invalidated)
                return bindNext()
            } catch (_: Exception) {
                return fail(Failure.REFUSED) { bindNext() }
            }
            bindWith(mac)
        }
        bindNext()
    }

    private fun authorisedMac(activity: Activity, onFailure: (Failure) -> Unit, onMac: (Mac) -> Unit) =
        authorisedMac(activity, { HardwareKeys.authMac() }, onFailure, onMac)

    private fun authorisedMac(activity: Activity, macFor: () -> Mac, onFailure: (Failure) -> Unit, onMac: (Mac) -> Unit) {
        if (Build.VERSION.SDK_INT < 30) {
            onFailure(Failure.REFUSED)
            return
        }
        val mac = try {
            macFor()
        } catch (_: KeyPermanentlyInvalidatedException) {
            onFailure(Failure.KEY_INVALIDATED)
            return
        } catch (_: Exception) {
            onFailure(Failure.REFUSED)
            return
        }
        val callback = object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                val authorised = result.cryptoObject?.mac
                if (authorised == null || activity.isFinishing || activity.isDestroyed) {
                    onFailure(Failure.NOT_CONFIRMED)
                } else {
                    onMac(authorised)
                }
            }

            override fun onAuthenticationError(errorCode: Int, errString: CharSequence?) {
                onFailure(Failure.NOT_CONFIRMED)
            }
        }
        try {
            BiometricPrompt.Builder(activity)
                .setTitle(activity.getString(R.string.screen_lock_prompt_title))
                .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG or BiometricManager.Authenticators.DEVICE_CREDENTIAL)
                .build()
                .authenticate(BiometricPrompt.CryptoObject(mac), CancellationSignal(), activity.mainExecutor, callback)
        } catch (_: Exception) {
            onFailure(Failure.REFUSED)
        }
    }
}
