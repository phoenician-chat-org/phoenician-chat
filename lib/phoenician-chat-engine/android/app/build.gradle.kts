plugins {
    id("com.android.application")
}

val pinnedJdkMajor = "21"
check(JavaVersion.current().majorVersion == pinnedJdkMajor) {
    "the Android build needs JDK $pinnedJdkMajor, not ${JavaVersion.current().majorVersion} (${System.getProperty("java.home")})"
}

val appVersion: String = Regex("\"version\"\\s*:\\s*\"([^\"]+)\"")
    .find(rootProject.file((findProperty("brandPackageJson") as String?) ?: "../package.json").readText())?.groupValues?.get(1)
    ?: error("no version in package.json")
val brandCandidate: Int = ((findProperty("brandCandidate") as String?) ?: "0")
    .let { text -> text.toIntOrNull()?.takeIf { it in 0..99 && text == it.toString() } ?: error("brandCandidate must be 0 to 99") }
val brandUpdates: Boolean = when (val value = findProperty("brandUpdates") as String?) {
    null, "false" -> false
    "true" -> true
    else -> error("brandUpdates must be true or false, not '$value'")
}
val appVersionCode: Int = run {
    val parts = Regex("^(\\d+)\\.(\\d+)\\.(\\d+)$").matchEntire(appVersion)?.destructured?.toList()
        ?: error("package.json version '$appVersion' isn't MAJOR.MINOR.PATCH")
    val (major, minor, patch) = parts.map { it.toInt() }
    check(minor < 100 && patch < 100) { "versionCode needs minor and patch < 100 (package.json: $appVersion)" }
    (major * 10000 + minor * 100 + patch) * 100 + brandCandidate
}

val brandApplicationId: String = (findProperty("brandApplicationId") as String?) ?: "chat.phoenician.engine"
val brandResDir: String? = findProperty("brandResDir") as String?
val brandAssetsModule: String? = findProperty("brandAssetsModule") as String?
val brandNativeLibs: String? = findProperty("brandNativeLibs") as String?
val brandSigningPrefix: String = ((findProperty("brandSigningPrefix") as String?) ?: "TP")
    .also { require(Regex("[A-Z]{2,4}").matches(it)) { "brandSigningPrefix must be 2 to 4 capital letters" } }
val brandAbis: List<String> = brandNativeLibs
    ?.let { dir -> file(dir).listFiles()?.filter { it.isDirectory }?.map { it.name }?.sorted() }
    .orEmpty()
    .ifEmpty { listOf("arm64-v8a", "x86_64") }

android {
    namespace = "chat.phoenician.engine"
    compileSdk = 36
    buildToolsVersion = "36.0.0"

    defaultConfig {
        applicationId = brandApplicationId
        minSdk = 28 // keep in sync with ANDROID_API in android/scripts/toolchain.sh
        targetSdk = 36
        versionCode = appVersionCode
        versionName = appVersion
        ndk { abiFilters += brandAbis }
        buildConfigField("boolean", "UPDATES", brandUpdates.toString())
    }

    buildFeatures {
        buildConfig = true
    }

    signingConfigs {
        // CI signs releases from secrets; nothing secret is ever in the repo.
        create("release") {
            System.getenv("${brandSigningPrefix}_KEYSTORE")?.let { storeFile = file(it) }
            storePassword = System.getenv("${brandSigningPrefix}_KEYSTORE_PASSWORD")
            keyAlias = System.getenv("${brandSigningPrefix}_KEY_ALIAS")
            keyPassword = System.getenv("${brandSigningPrefix}_KEY_PASSWORD")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            vcsInfo.include = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (System.getenv("${brandSigningPrefix}_KEYSTORE") != null) signingConfig = signingConfigs.getByName("release")
        }
    }

    if (brandResDir != null) {
        sourceSets["debug"].res.srcDir(brandResDir)
        sourceSets["release"].res.srcDir(brandResDir)
    }
    if (brandUpdates) {
        sourceSets["debug"].manifest.srcFile("src/updates/AndroidManifest.xml")
        sourceSets["release"].manifest.srcFile("src/updates/AndroidManifest.xml")
    }
    if (brandNativeLibs != null) {
        sourceSets["main"].jniLibs.srcDir(brandNativeLibs)
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    packaging {
        // Node opens the brand's addons by path (process.dlopen), which needs a real file.
        jniLibs.useLegacyPackaging = true
    }

    dependenciesInfo {
        includeInApk = false
        includeInBundle = false
    }
}

val cameraX = "1.4.2"

dependencies {
    implementation("androidx.webkit:webkit:1.18.0")
    implementation("androidx.camera:camera-camera2:$cameraX")
    implementation("androidx.camera:camera-lifecycle:$cameraX")
    implementation("androidx.camera:camera-view:$cameraX")
    implementation("androidx.lifecycle:lifecycle-runtime:2.8.7")
    implementation("com.google.zxing:core:3.5.3")
}

val stageAssets by tasks.registering(Exec::class) {
    workingDir = rootProject.projectDir.parentFile
    commandLine(listOfNotNull("node", "android/scripts/stage-assets.mjs", brandAssetsModule))
}
val checkNativeLibs by tasks.registering {
    doLast {
        val jni = file("src/main/jniLibs")
        val required = listOf("libnode.so", "libphoenicianbridge.so")
        val addonsDir = checkNotNull(brandNativeLibs) { "no addons: pass -PbrandNativeLibs=<dir>/<abi>/*.so" }
        for (abi in brandAbis) {
            for (lib in required) {
                check(File(jni, "$abi/$lib").isFile) { "$abi/$lib missing: run android/scripts/build-bridge.sh $abi" }
            }
            val addons = file(addonsDir).resolve(abi).listFiles()?.filter { it.name.endsWith(".so") }.orEmpty()
            check(addons.isNotEmpty()) { "$abi: no .so files in $addonsDir/$abi" }
            for (addon in addons) check(!File(jni, "$abi/${addon.name}").exists()) { "$abi/${addon.name} is in both jniLibs and brandNativeLibs" }
        }
    }
}
tasks.named("preBuild") { dependsOn(stageAssets, checkNativeLibs) }
