package chat.phoenician.engine

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.res.ColorStateList
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.Editable
import android.text.InputType
import android.view.ActionMode
import android.view.Gravity
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.Switch
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject

class PinActivity : Activity() {
    private lateinit var title: TextView
    private lateinit var hint: TextView
    private lateinit var pin: EditText
    private lateinit var confirm: EditText
    private lateinit var keyboard: KeyboardToggle
    private lateinit var error: TextView
    private lateinit var submit: Button
    private lateinit var networks: LinearLayout
    private val networkBoxes = mutableListOf<Pair<String, Switch>>()
    private lateinit var termsPanel: LinearLayout
    private val termsNotes = mutableListOf<Pair<String, View>>()
    private lateinit var halves: LinearLayout
    private lateinit var torSwitch: Switch
    private lateinit var halfHint: TextView
    private lateinit var torState: TextView
    private var halfShown = false
    private lateinit var torPanel: LinearLayout
    private var torSettings = JSONObject()
    private var torAvailable = false
    private var torActive = false
    private var torPasted: JSONObject? = null
    private var bridgeGivenOpen = false
    private var bridgeNote: Int? = null
    private var scannedBridge: String? = null
    private var torOptionsPanel: LinearLayout? = null
    private val networkChoice = mutableMapOf<String, Boolean>()
    private lateinit var noticesBox: Switch
    private lateinit var noticesDenied: TextView
    private lateinit var screenLock: SwitchRow
    private var screenLockQuiet = false
    private lateinit var screenLockHint: TextView
    private lateinit var updatePanel: LinearLayout
    private lateinit var updateSwitches: LinearLayout
    private lateinit var progressPanel: LinearLayout
    private lateinit var stage: TextView
    private lateinit var torBar: ProgressBar
    private lateinit var slowHint: TextView
    private val ticker = Handler(Looper.getMainLooper())
    private var pollRun = 0
    private var updateState: JSONObject? = null
    private var updateReady: Pair<StagedUpdate, String>? = null
    private var updateRead = 0
    private var creating = false
    private var hadProfiles = false
    private var roomScreenLock: Boolean? = null
    private var formRead = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        buildUi()
        NodeRuntime.start(this)
    }

    override fun onResume() {
        super.onResume()
        formRead = false
        Session.onAnswer = { Session.takeAnswer()?.let { showAnswer(it) } }
        val running = Session.unlocking
        if (running != null) {
            creating = running.create
            return showWorking()
        }
        showStarting()
        val answer = Session.takeAnswer()
        when {
            answer != null -> showAnswer(answer)
            Session.unlocked -> openMain()
            else -> readState()
        }
    }

    private fun readState(message: String? = null) {
        showStarting()
        NodeRuntime.request("app:state", "") { json ->
            if (Session.unlocked || Session.unlocking != null) return@request
            val reply = JSONObject(json)
            if (!reply.optBoolean("ok")) return@request showError(reply.optString("error", getString(R.string.error_generic)))
            val state = reply.getJSONObject("value")
            if (state.optBoolean("unlocked")) {
                // Node unlocked but we thought not (shouldn't happen): lock rather than show anything.
                NodeRuntime.request("session:lock", "") { readState(message) }
                return@request
            }
            hadProfiles = state.optBoolean("hasProfiles")
            roomScreenLock = state.optJSONObject("roomScreenLock")?.optBoolean("on")
            showScreenLockChoice(state.optBoolean("screenLockAtUnlock"))
            val create = state.optBoolean("create") || !hadProfiles
            showNetworkChoice(if (create) state.optJSONArray("networks") else null)
            showTerms(if (create) state.optJSONArray("networkTerms") else null)
            showHalfChoice(state.optJSONArray("halves"), if (create) state.optString("half") else null)
            showForm(create)
            if (state.optBoolean("startFailed")) error.text = getString(R.string.start_failed)
            if (state.optBoolean("saveFailed")) error.text = getString(R.string.save_failed)
            if (message != null) showError(message)
            formRead = true
            if (!hadProfiles) applyLoginDefaults()
            BridgeStore.ensure(this)
            readTorSettings()
            if (BuildConfig.UPDATES) readUpdates()
        }
    }

    override fun onPause() {
        super.onPause()
        Session.onAnswer = null
        stopProgress()
        pin.text.clear()
        confirm.text.clear()
        keyboard.show(false)
    }

    private fun buildUi() {
        val pad = (24 * resources.displayMetrics.density).toInt()
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad * 2, pad, pad)
            gravity = Gravity.CENTER_HORIZONTAL
        }
        val heading: View = if (resources.getBoolean(R.bool.pin_wordmark)) {
            ImageView(this).apply {
                setImageResource(R.drawable.pin_wordmark)
                contentDescription = getString(R.string.app_name)
                adjustViewBounds = true
                maxHeight = (WORDMARK_HEIGHT_DP * resources.displayMetrics.density).toInt()
                scaleType = ImageView.ScaleType.FIT_CENTER
            }
        } else {
            TextView(this).apply {
                text = getString(R.string.pin_heading)
                textSize = 40f
                setTextColor(getColor(R.color.accent))
                gravity = Gravity.CENTER
            }
        }
        title = TextView(this).apply { textSize = 24f; setTextColor(getColor(R.color.text)); gravity = Gravity.CENTER }
        hint = TextView(this).apply { setTextColor(getColor(R.color.text_dim)); gravity = Gravity.CENTER }
        pin = pinField(getString(R.string.pin))
        confirm = pinField(getString(R.string.confirm_pin))
        keyboard = KeyboardToggle(this, listOf(pin, confirm))
        error = TextView(this).apply { setTextColor(getColor(R.color.danger)); gravity = Gravity.CENTER }
        submit = Button(this).apply { setOnClickListener { submit() } }
        networks = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE }
        termsPanel = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE }
        confirm.setOnEditorActionListener { _, action, _ -> (action == EditorInfo.IME_ACTION_DONE).also { if (it) submit() } }
        pin.setOnEditorActionListener { _, action, _ ->
            (action == EditorInfo.IME_ACTION_DONE && !creating).also { if (it) submit() }
        }

        val noticesRow = switchRow(getString(R.string.notify_mode))
        noticesBox = noticesRow.toggle.apply {
            isChecked = Settings.notices(this@PinActivity)
            paintSwitchState(noticesRow.state, isChecked)
            setOnCheckedChangeListener { _, on ->
                paintSwitchState(noticesRow.state, on)
                Settings.setNotices(this@PinActivity, on)
                if (!on) Session.endWatch()
                noticesDenied.visibility = View.GONE
                if (on && !Notifier.allowed(this@PinActivity)) {
                    requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTICES_PERMISSION_REQUEST)
                }
            }
        }
        noticesDenied = small(R.string.notify_denied).apply { visibility = View.GONE }
        val torRow = switchRow(getString(R.string.half_tor))
        torSwitch = torRow.toggle
        torState = torRow.state
        halfHint = small(R.string.half_tor_hint)
        torPanel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            visibility = View.GONE
        }
        halves = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            visibility = View.GONE
            addView(small(R.string.halves_hint))
            addView(torRow.view)
            addView(halfHint)
            addView(torPanel)
        }
        screenLock = switchRow(getString(R.string.screen_lock_mode)).apply {
            view.visibility = View.GONE
            paintSwitchState(state, toggle.isChecked)
            toggle.setOnCheckedChangeListener { _, on ->
                paintSwitchState(state, on)
                if (!screenLockQuiet) onScreenLockTapped()
            }
        }
        screenLockHint = small(R.string.screen_lock_mode_hint).apply { visibility = View.GONE }
        updatePanel = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE }
        updateSwitches = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE }
        progressPanel = buildProgressPanel()
        listOf(
            updatePanel, heading, title, hint, progressPanel, keyboard.row(pin), confirm, halves, networks, termsPanel, error, submit,
            noticesRow.view, noticesDenied, small(R.string.notify_mode_hint),
            screenLock.view, screenLockHint, updateSwitches,
        )
            .forEach { column.addView(it, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = pad / 3 }) }
        if (heading is ImageView) (heading.layoutParams as LinearLayout.LayoutParams).bottomMargin = pad
        setContentView(ScrollView(this).apply { addView(column); padForSystemBars() })
    }

    private val switchTint by lazy { appSwitchTint(this) }

    private fun switchRow(label: String) = appSwitchRow(this, label)

    private fun paintSwitchState(state: TextView, on: Boolean) = paintAppSwitchState(state, on)

    private fun pinField(label: String) = EditText(this).apply {
        hint = label
        inputType = InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD
        imeOptions = EditorInfo.IME_ACTION_DONE or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING or EditorInfo.IME_FLAG_NO_EXTRACT_UI
        importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
        isLongClickable = false
        setTextIsSelectable(false)
        setTextColor(getColor(R.color.text))
        setHintTextColor(getColor(R.color.text_dim))
        // No copy/cut/paste/share of the PIN.
        val deny = object : ActionMode.Callback {
            override fun onCreateActionMode(mode: ActionMode, menu: Menu) = false
            override fun onPrepareActionMode(mode: ActionMode, menu: Menu) = false
            override fun onActionItemClicked(mode: ActionMode, item: MenuItem) = false
            override fun onDestroyActionMode(mode: ActionMode) {}
        }
        customSelectionActionModeCallback = deny
        customInsertionActionModeCallback = deny
    }

    private fun buildProgressPanel(): LinearLayout {
        val accent = ColorStateList.valueOf(getColor(R.color.accent))
        val fill = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        stage = TextView(this).apply { textSize = 18f; setTextColor(getColor(R.color.text)); gravity = Gravity.CENTER }
        torBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            progressTintList = accent
            visibility = View.GONE
        }
        slowHint = small(R.string.unlock_tor_slow).apply { gravity = Gravity.CENTER; visibility = View.GONE }
        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            visibility = View.GONE
            addView(ProgressBar(this@PinActivity).apply { isIndeterminate = true; indeterminateTintList = accent })
            listOf(stage, torBar, slowHint).forEach { addView(it, LinearLayout.LayoutParams(fill)) }
        }
    }

    private fun startProgress() {
        stopProgress()
        showProgress(null)
        progressPanel.visibility = View.VISIBLE
        pollProgress(pollRun)
    }

    private fun stopProgress() {
        pollRun += 1
        ticker.removeCallbacksAndMessages(null)
        progressPanel.visibility = View.GONE
    }

    private fun pollProgress(run: Int) {
        if (run != pollRun) return
        NodeRuntime.request("unlock:progress", "") { json ->
            if (run != pollRun) return@request
            showProgress(JSONObject(json).optJSONObject("value"))
            ticker.postDelayed({ pollProgress(run) }, PROGRESS_POLL_MS)
        }
    }

    private fun showProgress(progress: JSONObject?) {
        val step = progress?.optString("stage")
        val percent = (progress?.optInt("bootstrap", 0) ?: 0).coerceIn(0, 100)
        stage.text = when (step) {
            "tor" -> getString(R.string.unlock_stage_tor, percent)
            else -> getString(if (creating) R.string.unlock_stage_creating else R.string.unlock_stage_profile)
        }
        torBar.progress = percent
        torBar.visibility = if (step == "tor") View.VISIBLE else View.GONE
        slowHint.visibility = if (step == "tor" && progress?.optBoolean("slow") == true) View.VISIBLE else View.GONE
    }

    private fun small(textRes: Int) = TextView(this).apply {
        text = getString(textRes); textSize = 12f; setTextColor(getColor(R.color.text_dim))
    }

    private fun showNetworkChoice(list: JSONArray?) {
        networks.removeAllViews()
        networkBoxes.clear()
        if (list == null || list.length() < 2) return
        networks.addView(TextView(this).apply {
            text = getString(R.string.networks_heading); setTextColor(getColor(R.color.text))
        })
        for (i in 0 until list.length()) {
            val entry = list.getJSONObject(i)
            val id = entry.getString("id")
            val row = switchRow(entry.optString("label", id))
            row.toggle.isChecked = networkChoice[id] ?: entry.optBoolean("on")
            paintSwitchState(row.state, row.toggle.isChecked)
            row.toggle.setOnCheckedChangeListener { _, on -> networkChoice[id] = on; paintSwitchState(row.state, on); paintTerms() }
            networkBoxes.add(id to row.toggle)
            networks.addView(row.view)
            deliveryText(entry.optString("delivery"))?.let { networks.addView(small(it)) }
        }
        networks.addView(small(R.string.networks_change_later))
    }

    private fun showTerms(list: JSONArray?) {
        termsPanel.removeAllViews()
        termsNotes.clear()
        if (list == null) return
        for (i in 0 until list.length()) {
            val entry = list.getJSONObject(i)
            val note = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
            note.addView(TextView(this).apply {
                text = entry.optString("text"); textSize = 12f; setTextColor(getColor(R.color.text_dim))
            })
            note.addView(TextView(this).apply {
                text = "${entry.optString("link")}: ${entry.optString("address")}"; textSize = 12f
                setTextColor(getColor(R.color.text_dim)); setTextIsSelectable(true)
            })
            termsNotes.add(entry.optString("id") to note)
            termsPanel.addView(note)
        }
        paintTerms()
    }

    private fun paintTerms() {
        for ((id, note) in termsNotes) {
            val box = networkBoxes.firstOrNull { it.first == id }?.second
            note.visibility = if (networkBoxes.isEmpty() || box?.isChecked == true) View.VISIBLE else View.GONE
        }
    }

    private fun showHalfChoice(list: JSONArray?, createHalf: String?) {
        halfShown = false
        torSwitch.setOnCheckedChangeListener(null)
        if (list == null || list.length() < 2) return
        val tor = createHalf?.let { it == "tor" } ?: Settings.tor(this)
        torSwitch.isChecked = tor
        showHalfHint(tor)
        torSwitch.setOnCheckedChangeListener { _, on -> Settings.setTor(this@PinActivity, on); showHalfHint(on) }
        halfShown = true
    }

    private fun showHalfHint(on: Boolean) {
        halfHint.text = getString(
            when {
                !on -> R.string.half_direct_hint
                torActive -> R.string.tor_builtin_hint
                else -> R.string.half_tor_hint
            },
        )
        torPanel.visibility = if (on && halfShown && torAvailable) View.VISIBLE else View.GONE
        paintSwitchState(torState, on)
        if (Build.VERSION.SDK_INT >= 30) {
            torSwitch.stateDescription = getString(if (on) R.string.half_tor else R.string.half_direct)
        }
    }

    // Device settings, read and written before any credential; an unlock never touches them (duress).
    private fun readTorSettings() {
        NodeRuntime.request("tor:read", "") { json ->
            val reply = JSONObject(json)
            val value = reply.optJSONObject("value")
            if (!reply.optBoolean("ok") || value == null) return@request
            torAvailable = value.optBoolean("available")
            torActive = value.optBoolean("active")
            torSettings = value.optJSONObject("settings") ?: JSONObject()
            torPasted = value.optJSONObject("pasted")
            if (offerStoredBridge()) return@request
            showTorPanel()
            showHalfHint(torSwitch.isChecked)
            torOptionsPanel?.let { fillTorOptions(it) }
        }
    }

    private fun offerStoredBridge(): Boolean {
        if (storedBridgeOffered || !torActive || torPasted?.optInt("count", -1) != 0) return false
        storedBridgeOffered = true
        val text = BridgeStore.load(this) ?: return false
        NodeRuntime.request("tor:bridge-set", JSONObject().put("text", text).toString()) { readTorSettings() }
        return true
    }

    private fun bridgesHeld() = (torPasted?.optInt("count", 0) ?: 0) > 0

    private fun saveTorSettings(onSaved: (() -> Unit)? = null) {
        val arg = JSONObject().put("settings", JSONObject(torSettings.toString())).toString()
        NodeRuntime.request("tor:write", arg) { json ->
            val reply = JSONObject(json)
            if (!reply.optBoolean("ok")) showError(reply.optString("error", getString(R.string.error_generic)))
            else onSaved?.invoke()
        }
    }

    private fun useBridges(text: String) {
        NodeRuntime.request("tor:bridge-set", JSONObject().put("text", text).toString()) { json ->
            if (JSONObject(json).optBoolean("ok")) {
                bridgeNote = try {
                    BridgeStore.save(this, text)
                    null
                } catch (_: Exception) {
                    R.string.tor_bridge_not_saved
                }
            } else {
                bridgeNote = R.string.tor_bridge_refused
            }
            readTorSettings()
        }
    }

    private fun removeBridges() {
        try {
            BridgeStore.clear(this)
        } catch (_: Exception) {
        }
        NodeRuntime.request("tor:bridge-clear", "") { json ->
            bridgeNote = if (JSONObject(json).optBoolean("ok")) null else R.string.error_generic
            bridgeGivenOpen = false
            readTorSettings()
        }
    }

    private fun showTorPanel() {
        torPanel.removeAllViews()
        if (!torAvailable) return
        torPanel.addView(Button(this).apply {
            text = getString(R.string.tor_advanced)
            setOnClickListener { showTorOptions() }
        })
    }

    private fun showTorOptions() {
        val pad = (16 * resources.displayMetrics.density).toInt()
        val options = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
            setBackgroundColor(getColor(R.color.background))
        }
        fillTorOptions(options)
        torOptionsPanel = options
        AlertDialog.Builder(this)
            .setTitle(R.string.tor_advanced)
            .setView(ScrollView(this).apply { addView(options) })
            .setPositiveButton(android.R.string.ok, null)
            .setOnDismissListener {
                if (torOptionsPanel === options) torOptionsPanel = null
                bridgeGivenOpen = false
                bridgeNote = null
                scannedBridge = null
            }
            .show()
    }

    private fun fillTorOptions(panel: LinearLayout) {
        panel.removeAllViews()
        val builtIn = torSettings.optString("provider") == "bundled"
        val own = switchRow(getString(R.string.tor_own))
        own.toggle.isChecked = !builtIn
        paintSwitchState(own.state, !builtIn)
        own.toggle.setOnCheckedChangeListener { _, on ->
            torSettings.put("provider", if (on) "external" else "bundled")
            saveTorSettings()
            fillTorOptions(panel)
        }
        if (builtIn) addBridgeChoice(panel)
        panel.addView(own.view)
        panel.addView(small(R.string.tor_own_hint))
        if (builtIn != torActive) panel.addView(small(R.string.tor_next_start))
        if (!builtIn) return
        val forget = switchRow(getString(R.string.tor_forget))
        val forgets = !torSettings.optBoolean("keepState", true)
        forget.toggle.isChecked = forgets
        paintSwitchState(forget.state, forgets)
        forget.toggle.setOnCheckedChangeListener { _, on ->
            torSettings.put("keepState", !on)
            paintSwitchState(forget.state, on)
            saveTorSettings()
        }
        panel.addView(forget.view)
        panel.addView(small(R.string.tor_forget_hint))
    }

    private fun addBridgeChoice(panel: LinearLayout) {
        panel.addView(TextView(this).apply { text = getString(R.string.tor_bridge); setTextColor(getColor(R.color.text)) })
        val bridges = RadioGroup(this)
        listOf("none" to R.string.tor_bridge_none, "obfs4" to R.string.tor_bridge_obfs4, "snowflake" to R.string.tor_bridge_snowflake)
            .forEach { (kind, label) ->
                bridges.addView(RadioButton(this).apply {
                    id = View.generateViewId()
                    text = getString(label)
                    setTextColor(getColor(R.color.text))
                    buttonTintList = switchTint
                    isChecked = !bridgesHeld() && !bridgeGivenOpen && torSettings.optString("bridge") == kind
                    setOnClickListener {
                        torSettings.put("bridge", kind)
                        bridgeGivenOpen = false
                        bridgeNote = null
                        val held = bridgesHeld()
                        saveTorSettings { if (held) removeBridges() else fillTorOptions(panel) }
                    }
                })
            }
        if (torPasted != null) {
            bridges.addView(RadioButton(this).apply {
                id = View.generateViewId()
                text = getString(R.string.tor_bridge_given)
                setTextColor(getColor(R.color.text))
                buttonTintList = switchTint
                isChecked = bridgesHeld() || bridgeGivenOpen
                setOnClickListener {
                    bridgeGivenOpen = true
                    fillTorOptions(panel)
                }
            })
        }
        panel.addView(bridges)
        if (torPasted != null && (bridgesHeld() || bridgeGivenOpen)) addGivenBridgeControls(panel)
        panel.addView(small(R.string.tor_bridge_hint))
        panel.addView(small(R.string.tor_bridge_next_unlock))
    }

    private fun addGivenBridgeControls(panel: LinearLayout) {
        val pasted = torPasted ?: return
        if (bridgesHeld()) {
            val kinds = pasted.optJSONArray("kinds")
            val names = (0 until (kinds?.length() ?: 0)).joinToString(", ") { kinds!!.optString(it) }
            panel.addView(TextView(this).apply {
                text = getString(R.string.tor_bridge_held, pasted.optInt("count"), names)
                setTextColor(getColor(R.color.text))
            })
        }
        val field = EditText(this).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            imeOptions = EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING or EditorInfo.IME_FLAG_NO_EXTRACT_UI
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
            minLines = 3
            setTextColor(getColor(R.color.text))
        }
        scannedBridge?.let { field.setText(it) }
        scannedBridge = null
        panel.addView(field)
        panel.addView(LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            addView(Button(this@PinActivity).apply {
                text = getString(R.string.tor_bridge_use)
                setOnClickListener { useBridges(BridgeStore.takeText(field.text)) }
            })
            addView(Button(this@PinActivity).apply {
                text = getString(R.string.tor_bridge_scan)
                setOnClickListener { scanBridge() }
            })
            if (bridgesHeld()) {
                addView(Button(this@PinActivity).apply {
                    text = getString(R.string.tor_bridge_remove)
                    setOnClickListener { removeBridges() }
                })
            }
        })
        bridgeNote?.let { note ->
            panel.addView(TextView(this).apply { text = getString(note); setTextColor(getColor(R.color.danger)) })
        }
        panel.addView(small(R.string.tor_bridge_given_hint))
    }

    private fun scanBridge() {
        if (Session.unlocked) return
        startActivityForResult(Intent(this, ScanActivity::class.java).putExtra(ScanActivity.EXTRA_GATE, true), BRIDGE_SCAN_REQUEST)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != BRIDGE_SCAN_REQUEST || resultCode != RESULT_OK) return
        if (Session.unlocked || torOptionsPanel == null || !(bridgeGivenOpen || bridgesHeld())) return
        val text = data?.getStringExtra(ScanActivity.EXTRA_TEXT) ?: return
        if (text.length > ScanActivity.MAX_TEXT_LENGTH || !SCANNED_BRIDGE_TEXT.matches(text)) return
        scannedBridge = text
    }

    private fun applyLoginDefaults() {
        if (Settings.loginDefaultsApplied(this)) return
        Settings.setLoginDefaultsApplied(this)
        if (!noticesBox.isChecked) noticesBox.isChecked = true
        applyScreenLockDefault()
    }

    private fun applyScreenLockDefault() {
        if (Build.VERSION.SDK_INT < 30 || screenLockShown()) return
        if (roomScreenLock == null) {
            try {
                HardwareKeys.renewAuthKey()
            } catch (_: Exception) {
                return
            }
        }
        val arg = JSONObject().put("profiles", 0).put("screenLock", true).toString()
        NodeRuntime.request("profile:rekey", arg, ByteArray(0)) { json ->
            val reply = JSONObject(json)
            if (!reply.optBoolean("ok") || !reply.optBoolean("value")) return@request
            screenLockSaved(true)
        }
    }

    private fun screenLockShown(): Boolean = roomScreenLock ?: Settings.screenLockAtUnlock(this)

    private fun screenLockSaved(on: Boolean) {
        if (roomScreenLock == null) Settings.setScreenLockAtUnlock(this, on) else roomScreenLock = on
        showScreenLockChecked(on)
    }

    private fun showScreenLockChecked(on: Boolean) {
        screenLockQuiet = true
        screenLock.toggle.isChecked = on
        screenLockQuiet = false
    }

    private fun readUpdates() {
        val run = ++updateRead
        NodeRuntime.request("updates:read", "") { json ->
            val reply = JSONObject(json)
            val value = reply.optJSONObject("value")
            if (run != updateRead) return@request
            val staged = if (reply.optBoolean("ok") && value != null) StagedUpdate.fromReady(this, value.optJSONObject("ready")) else null
            updateState = if (reply.optBoolean("ok")) value else null
            if (staged == null || updateReady?.first?.sameAs(staged) != true) updateReady = null
            showUpdates()
            if (staged == null || updateReady != null) return@request
            val app = applicationContext
            Thread({
                val verified = UpdateFile.verify(app, staged)
                runOnUiThread {
                    if (run != updateRead || verified == null || isDestroyed) return@runOnUiThread
                    updateReady = staged to (verified.versionName ?: "")
                    showUpdates()
                }
            }, "update-verify").start()
        }
    }

    private fun saveUpdateSettings(on: Boolean) {
        val settings = JSONObject().put("asked", true).put("on", on).put("testBuilds", false)
        NodeRuntime.request("updates:write", JSONObject().put("settings", settings).toString()) { json ->
            val reply = JSONObject(json)
            if (!reply.optBoolean("ok")) showError(reply.optString("error", getString(R.string.error_generic)))
            readUpdates()
        }
    }

    private fun showUpdates() {
        updatePanel.removeAllViews()
        updateSwitches.removeAllViews()
        val settings = updateState?.optJSONObject("settings")
        if (settings != null && submit.visibility == View.VISIBLE) {
            val on = settings.optBoolean("on")
            val checks = switchRow(getString(R.string.update_checks))
            checks.toggle.isChecked = on
            paintSwitchState(checks.state, on)
            checks.toggle.setOnCheckedChangeListener { _, now -> saveUpdateSettings(on = now) }
            updateSwitches.addView(checks.view)
            updateReady?.let { (staged, versionName) ->
                updatePanel.addView(TextView(this).apply { text = getString(R.string.update_ready, versionName); setTextColor(getColor(R.color.text)) })
                updatePanel.addView(Button(this).apply {
                    text = getString(R.string.update_install)
                    setOnClickListener { startActivity(staged.into(Intent(this@PinActivity, UpdateActivity::class.java))) }
                })
            }
        }
        updatePanel.visibility = if (updatePanel.childCount > 0) View.VISIBLE else View.GONE
        updateSwitches.visibility = if (updateSwitches.childCount > 0) View.VISIBLE else View.GONE
    }

    private fun showScreenLockChoice(on: Boolean) {
        if (Settings.screenLockAtUnlock(this) != on) Settings.setScreenLockAtUnlock(this, on)
        val offered = Build.VERSION.SDK_INT >= 30 && !hadProfiles
        showScreenLockChecked(screenLockShown())
        screenLock.view.visibility = if (offered) View.VISIBLE else View.GONE
        screenLockHint.visibility = screenLock.view.visibility
    }

    private fun onScreenLockTapped() {
        val on = screenLock.toggle.isChecked
        showScreenLockChecked(!on)
        if (Build.VERSION.SDK_INT < 30 || hadProfiles || submit.visibility != View.VISIBLE || !submit.isEnabled) return
        if (on && roomScreenLock == null) {
            try {
                HardwareKeys.renewAuthKey()
            } catch (_: Exception) {
                return showError(getString(R.string.hardware_error))
            }
        }
        val arg = JSONObject().put("profiles", 0).put("screenLock", on).toString()
        NodeRuntime.request("profile:rekey", arg, ByteArray(0)) { json ->
            val reply = JSONObject(json)
            if (!reply.optBoolean("ok") || !reply.optBoolean("value")) {
                return@request showError(reply.optString("error", getString(R.string.error_generic)))
            }
            screenLockSaved(on)
        }
    }

    private fun chosenHalf(): String = if (torSwitch.isChecked) "tor" else "direct"

    private fun requestArg(): JSONObject {
        val arg = JSONObject()
        if (creating && networkBoxes.isNotEmpty()) {
            val switches = JSONObject()
            networkBoxes.forEach { (id, box) -> switches.put(id, box.isChecked) }
            arg.put("switches", switches)
        }
        if (halfShown) arg.put("half", chosenHalf())
        if (Settings.notices(this)) arg.put("notice", true)
        return arg
    }

    private fun deliveryText(delivery: String): Int? = when (delivery) {
        "direct" -> R.string.network_delivery_direct
        "relays" -> R.string.network_delivery_relays
        else -> null
    }

    private fun showStarting() {
        stopProgress()
        title.text = getString(if (Session.locking) R.string.stopping else R.string.starting)
        hint.text = ""
        error.text = ""
        listOf(pin, confirm, networks, termsPanel, halves, submit).forEach { it.visibility = View.GONE }
        listOf(screenLock.view, screenLockHint, updatePanel, updateSwitches).forEach { it.visibility = View.GONE }
        keyboard.button.visibility = View.GONE
    }

    private fun showForm(create: Boolean) {
        creating = create
        stopProgress()
        title.text = getString(if (create) R.string.create_title else R.string.unlock_title)
        hint.text = if (create) {
            getString(R.string.create_hint, NewCredential.MIN_NEW_PIN_LENGTH, NewCredential.MIN_PASSPHRASE_LENGTH)
        } else {
            ""
        }
        submit.text = getString(if (create) R.string.create_button else R.string.unlock_button)
        pin.visibility = View.VISIBLE
        keyboard.button.visibility = View.VISIBLE
        confirm.visibility = if (create) View.VISIBLE else View.GONE
        networks.visibility = if (create && networkBoxes.isNotEmpty()) View.VISIBLE else View.GONE
        termsPanel.visibility = if (create && termsNotes.isNotEmpty()) View.VISIBLE else View.GONE
        halves.visibility = if (halfShown) View.VISIBLE else View.GONE
        submit.visibility = View.VISIBLE
        submit.isEnabled = true
        showUpdates()
        pin.requestFocus()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != NOTICES_PERMISSION_REQUEST || Notifier.allowed(this)) return
        noticesBox.isChecked = false
        noticesDenied.visibility = View.VISIBLE
    }

    private fun showError(message: String) {
        error.text = message
        submit.isEnabled = true
    }

    private fun showWorking() {
        title.text = getString(if (creating) R.string.creating else R.string.unlocking)
        hint.text = ""
        error.text = ""
        listOf(pin, confirm, networks, termsPanel, halves, submit).forEach { it.visibility = View.GONE }
        listOf(updatePanel, updateSwitches).forEach { it.visibility = View.GONE }
        keyboard.button.visibility = View.GONE
        startProgress()
    }

    private fun retry(message: String) {
        if (!formRead) return readState(message)
        showForm(creating)
        showError(message)
    }

    private fun submit() {
        if (!submit.isEnabled || submit.visibility != View.VISIBLE) return
        val wait = Attempts.waitSeconds(this)
        if (wait > 0) {
            pin.text.clear()
            confirm.text.clear()
            return showError(getString(R.string.too_many_attempts, wait))
        }
        submit.isEnabled = false
        error.text = ""
        if (!creating) return send(null)
        val letters = keyboard.letters
        val p = takeUtf8(pin.text)
        val c = takeUtf8(confirm.text)
        val problem = NewCredential.problem(this, p, c, letters)
        c.fill(0)
        if (problem != null) {
            p.fill(0)
            return showError(problem)
        }
        send(p)
    }

    private fun send(fresh: ByteArray?) {
        val lockAsks = Session.lockAsks
        val perUseAuth = Settings.screenLockAtUnlock(this)
        val raw = fresh ?: takeUtf8(pin.text)
        try {
            HardwareKeys.prepare(perUseAuth)
        } catch (_: Exception) {
            raw.fill(0)
            // Keystore refused: typically no screen lock set on the phone.
            return showError(getString(R.string.hardware_error))
        }
        // The same prompt and the same failure for every PIN: nothing before Node knows which it is.
        BindingIds.read { ids ->
            ScreenLockAuth.bindUnder(this, listOf(raw), ids, perUseAuth, { bound ->
                raw.fill(0)
                request(fresh != null, bound, lockAsks)
            }, { failure ->
                raw.fill(0)
                showError(ScreenLockAuth.message(this, failure))
            })
        }
    }

    private fun request(create: Boolean, bound: BoundPins, lockAsks: Int) {
        if (isDestroyed || Session.unlocking != null || Session.lockAsks != lockAsks) {
            bound.wipe()
            submit.isEnabled = true
            return
        }
        val json = bound.withBindings(requestArg())
        val secret = bound.secret(copies = if (create) 2 else 1)
        if (create && halfShown) Settings.setTor(this, torSwitch.isChecked)
        val arg = if (json.length() == 0) "" else json.toString()
        showWorking()
        Session.unlock(UnlockRun(create, clearsAttempts = !create || !hadProfiles, lockAsks), arg, secret)
    }

    private fun showAnswer(answer: UnlockAnswer) = when (answer.end) {
        UnlockEnd.OPENED -> if (answer.create) openAfterCreate() else openAfterUnlock()
        UnlockEnd.REFUSED -> retry(getString(if (answer.create) R.string.pin_in_use else R.string.incorrect_pin))
        UnlockEnd.FAILED -> retry(answer.error.ifEmpty { getString(R.string.error_generic) })
        UnlockEnd.LOCKED -> readState()
    }

    private fun openMain() {
        startActivity(Intent(this, MainActivity::class.java))
        finish()
    }

    private fun openAfterUnlock() {
        NodeRuntime.request("app:state", "") { json ->
            val asks = JSONObject(json).optJSONObject("value")?.optBoolean("keepWipePin") == true
            val main = Intent(this, MainActivity::class.java)
            if (asks) startActivities(arrayOf(main, Intent(this, KeepWipePinActivity::class.java))) else startActivity(main)
            finish()
        }
    }

    private fun openAfterCreate() {
        AfterCreateActivity.openAboveMain(this)
        finish()
    }

    companion object {
        private const val WORDMARK_HEIGHT_DP = 48
        private const val PROGRESS_POLL_MS = 400L
        private const val NOTICES_PERMISSION_REQUEST = 1
        private const val BRIDGE_SCAN_REQUEST = 3
        private val SCANNED_BRIDGE_TEXT = Regex("[ -~\r\n]+")
        private var storedBridgeOffered = false

        /** UTF-8 of the field's text, without a String; clears the field. */
        fun takeUtf8(text: Editable): ByteArray {
            var size = 0
            var i = 0
            while (i < text.length) {
                val cp = Character.codePointAt(text, i)
                size += when { cp < 0x80 -> 1; cp < 0x800 -> 2; cp < 0x10000 -> 3; else -> 4 }
                i += Character.charCount(cp)
            }
            val out = ByteArray(size)
            var o = 0
            i = 0
            while (i < text.length) {
                val cp = Character.codePointAt(text, i)
                when {
                    cp < 0x80 -> out[o++] = cp.toByte()
                    cp < 0x800 -> {
                        out[o++] = (0xC0 or (cp shr 6)).toByte(); out[o++] = (0x80 or (cp and 0x3F)).toByte()
                    }
                    cp < 0x10000 -> {
                        out[o++] = (0xE0 or (cp shr 12)).toByte(); out[o++] = (0x80 or ((cp shr 6) and 0x3F)).toByte()
                        out[o++] = (0x80 or (cp and 0x3F)).toByte()
                    }
                    else -> {
                        out[o++] = (0xF0 or (cp shr 18)).toByte(); out[o++] = (0x80 or ((cp shr 12) and 0x3F)).toByte()
                        out[o++] = (0x80 or ((cp shr 6) and 0x3F)).toByte(); out[o++] = (0x80 or (cp and 0x3F)).toByte()
                    }
                }
                i += Character.charCount(cp)
            }
            text.clear()
            return out
        }
    }
}
