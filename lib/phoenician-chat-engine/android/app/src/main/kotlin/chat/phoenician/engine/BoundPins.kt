package chat.phoenician.engine

import org.json.JSONArray
import org.json.JSONObject

class BindingIds(val ids: List<Int>, val newId: Int?) {
    companion object {
        fun from(state: JSONObject?): BindingIds? {
            val list = state?.optJSONArray("bindingIds") ?: return null
            val ids = (0 until list.length()).map { list.getInt(it) }
            if (ids.isEmpty()) return null
            return BindingIds(ids, if (state.has("newBindingId")) state.getInt("newBindingId") else null)
        }

        fun read(onRead: (BindingIds?) -> Unit) {
            NodeRuntime.request("profile:binding-ids", "") { json ->
                val reply = JSONObject(json)
                onRead(if (reply.optBoolean("ok")) from(reply.optJSONObject("value")) else null)
            }
        }
    }
}

class BoundPins(private val bindings: List<Int>?, private val fields: List<ByteArray>) {
    fun secret(copies: Int = 1): ByteArray {
        val all = (1..copies).flatMap { fields }
        return CredentialsActivity.frame(all).also { wipe() }
    }

    fun withBindings(arg: JSONObject): JSONObject = arg.apply { if (bindings != null) put("bindings", JSONArray(bindings)) }

    fun wipe() = fields.forEach { it.fill(0) }
}
