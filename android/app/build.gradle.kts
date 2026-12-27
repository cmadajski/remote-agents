plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

// A personal debug build may allow one literal Tailscale IPv4. No endpoint in source control.
val relayIp = providers.gradleProperty("relayTailnetIp").orNull ?: ""
if (relayIp.isNotEmpty()) {
    val parts = relayIp.split('.').mapNotNull(String::toIntOrNull)
    require(parts.size == 4 && parts.joinToString(".") == relayIp && parts[0] == 100 &&
        parts[1] in 64..127 && parts.all { it in 0..255 } && relayIp != "100.100.100.100") {
        "relayTailnetIp must be the workstation's literal Tailscale IPv4 (100.64.0.0/10)"
    }
}

abstract class GenerateDebugNetworkPolicy : DefaultTask() {
    @get:Input abstract val ip: Property<String>
    @get:OutputDirectory abstract val resources: DirectoryProperty

    @TaskAction fun generate() {
        val host = ip.get()
        val exception = if (host.isEmpty()) "" else """
            <domain-config cleartextTrafficPermitted="true">
                <domain includeSubdomains="false">$host</domain>
            </domain-config>"""
        val file = resources.file("xml/relay_network_policy.xml").get().asFile
        file.parentFile.mkdirs()
        file.writeText("""<network-security-config>
            <base-config cleartextTrafficPermitted="false"/>$exception
        </network-security-config>""")
    }
}

androidComponents.onVariants(androidComponents.selector().withBuildType("debug")) { variant ->
    val policy = tasks.register<GenerateDebugNetworkPolicy>("generateRelayNetworkPolicy") {
        ip.set(relayIp)
        resources.set(layout.buildDirectory.dir("generated/relayNetworkPolicy"))
    }
    variant.sources.res?.addGeneratedSourceDirectory(policy, GenerateDebugNetworkPolicy::resources)
}

android {
    namespace = "dev.relay.app"
    compileSdk = 36
    buildToolsVersion = "35.0.0"

    defaultConfig {
        applicationId = "dev.relay.app"
        minSdk = 28
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildFeatures { compose = true; buildConfig = true }
    buildTypes {
        debug { buildConfigField("String", "TAILNET_IP", "\"$relayIp\"") }
        release { buildConfigField("String", "TAILNET_IP", "\"\"") }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin {
    compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) }
}

dependencies {
    val compose = platform("androidx.compose:compose-bom:2025.10.01")
    implementation(compose)
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.ui:ui-tooling-preview")
    debugImplementation("androidx.compose.ui:ui-tooling")
    implementation("androidx.activity:activity-compose:1.11.0")
    implementation("androidx.lifecycle:lifecycle-viewmodel-ktx:2.9.4")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.9.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")

    testImplementation("junit:junit:4.13.2")
    androidTestImplementation(compose)
    androidTestImplementation("androidx.test:runner:1.7.0")
    // Compose's transitive Espresso 3.5 uses InputManager.getInstance(), absent on API 37.
    androidTestImplementation("androidx.test.espresso:espresso-core:3.7.0")
    androidTestImplementation("androidx.test.ext:junit:1.3.0")
    androidTestImplementation("androidx.compose.ui:ui-test-junit4")
    debugImplementation("androidx.compose.ui:ui-test-manifest")
}
