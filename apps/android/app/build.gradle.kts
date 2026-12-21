import groovy.json.JsonSlurper

plugins {
    alias(libs.plugins.android.application)
}

android {
    namespace = "dev.bossagent.android"
    compileSdk = 37

    defaultConfig {
        applicationId = "dev.bossagent.android"
        minSdk = 26
        // Not 37 yet: targeting Android 17 needs the local-network permission for a Hub on
        // the LAN, and stops the page's sounds while the app is in the background.
        targetSdk = 36
        // CI passes the number of commits on main, so each build HQ offers is newer than the
        // one before it (ADR-0048). A build made elsewhere is 1, older than any of them.
        versionCode = providers.gradleProperty("boss.versionCode").map(String::toInt).getOrElse(1)
        versionName = "0.$versionCode"
    }

    // One key for every release build is what lets each install over the last. It is the
    // repository's Actions secret; without it, as in a fork, a release build stays unsigned.
    val releaseKeystore = providers.environmentVariable("ANDROID_RELEASE_KEYSTORE_FILE").orNull
    signingConfigs {
        if (releaseKeystore != null) {
            create("release") {
                storeFile = file(releaseKeystore)
                storeType = "pkcs12"
                storePassword = providers.environmentVariable("ANDROID_RELEASE_PASSWORD").get()
                keyAlias = "boss"
                keyPassword = storePassword
            }
        }
    }

    buildTypes {
        debug {
            // Beside the release app rather than in its place: a debug build is signed with the
            // key of the computer that built it, so it could not install over the release app.
            applicationIdSuffix = ".debug"
        }
        release {
            signingConfig = signingConfigs.findByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        // targetSdk stays at 36 on purpose, as said above.
        disable += "OldTargetApi"
    }
}

dependencies {
    implementation(libs.androidx.activity)
    implementation(libs.androidx.core)
    implementation(libs.androidx.webkit)
    testImplementation(libs.junit)
}

androidComponents {
    onVariants { variant ->
        val strings = tasks.register<CatalogStrings>("${variant.name}CatalogStrings") {
            catalogs.set(layout.projectDirectory.dir("../../../packages/i18n/locales"))
        }
        variant.sources.res?.addGeneratedSourceDirectory(strings, CatalogStrings::output)
    }
}

/**
 * Every word the Operator reads comes from packages/i18n/locales/, the app's too. This
 * turns each catalog's `app` group into Android string resources, `app.address.label`
 * becoming `R.string.app_address_label`, so the words are written and translated there.
 */
abstract class CatalogStrings : DefaultTask() {
    @get:InputDirectory
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val catalogs: DirectoryProperty

    @get:OutputDirectory
    abstract val output: DirectoryProperty

    @TaskAction
    fun generate() {
        val out = output.get().asFile
        out.deleteRecursively()
        val files = catalogs.get().asFile.listFiles { file -> file.extension == "json" }.orEmpty().sortedBy { it.name }
        val tags = files.map { it.nameWithoutExtension }
        val source = files.firstOrNull { it.nameWithoutExtension == SOURCE } ?: throw GradleException("no $SOURCE.json in ${catalogs.get()}")
        // A placeholder's position is its place in the English, so a translation may reorder them.
        val order = messages(source).mapValues { (_, text) -> PLACEHOLDER.findAll(text).map { it.groupValues[1] }.distinct().toList() }
        if (order.isEmpty()) throw GradleException("$SOURCE.json has no app messages")
        for (file in files) {
            val xml = StringBuilder()
            xml.append("<?xml version=\"1.0\" encoding=\"utf-8\"?>\n")
            xml.append("<!-- Generated from packages/i18n/locales/${file.name}: edit the catalog, not this file. -->\n")
            xml.append("<resources>\n")
            for ((key, text) in messages(file)) {
                val names = order[key] ?: throw GradleException("${file.name}: $key is not in $SOURCE.json")
                xml.append("    <string name=\"").append(key.replace('.', '_')).append('"')
                if (names.isEmpty() && '%' in text) xml.append(" formatted=\"false\"")
                xml.append('>').append(resource(text, names, "${file.name}: $key")).append("</string>\n")
            }
            xml.append("</resources>\n")
            val target = File(out, "${qualifier(file.nameWithoutExtension, tags)}/strings.xml")
            target.parentFile.mkdirs()
            target.writeText(xml.toString(), Charsets.UTF_8)
        }
    }

    /** The `app` group's messages, by dotted key. */
    private fun messages(file: File): Map<String, String> {
        val catalog = JsonSlurper().parseText(file.readText(Charsets.UTF_8)) as Map<*, *>
        val found = linkedMapOf<String, String>()
        fun walk(node: Any?, path: String) {
            when {
                node is String -> found[path] = node
                node is Map<*, *> && node.containsKey("other") && node.keys.all { it in PLURAL_FORMS } ->
                    throw GradleException("${file.name}: $path has plural forms, which are not turned into Android plurals yet")
                node is Map<*, *> -> for ((key, child) in node) walk(child, "$path.$key")
                else -> throw GradleException("${file.name}: $path is neither a message nor a group")
            }
        }
        catalog["app"]?.let { walk(it, "app") }
        return found
    }

    /** [text] as the body of a `<string>`, with `{name}` as the positional `%N$s`. */
    private fun resource(text: String, names: List<String>, where: String): String {
        val escaped = StringBuilder()
        for ((index, char) in text.withIndex()) {
            when {
                char == '\\' -> escaped.append("\\\\")
                char == '\'' -> escaped.append("\\'")
                char == '"' -> escaped.append("\\\"")
                char == '\n' -> escaped.append("\\n")
                char == '&' -> escaped.append("&amp;")
                char == '<' -> escaped.append("&lt;")
                char == '>' -> escaped.append("&gt;")
                char == '%' && names.isNotEmpty() -> escaped.append("%%")
                (char == '@' || char == '?') && index == 0 -> escaped.append('\\').append(char)
                else -> escaped.append(char)
            }
        }
        return PLACEHOLDER.replace(escaped) { match ->
            val position = names.indexOf(match.groupValues[1]) + 1
            if (position == 0) throw GradleException("$where: {${match.groupValues[1]}} is not in the English")
            "%$position\$s"
        }
    }

    /**
     * The values directory for a catalog's tag: the default for English, otherwise the
     * language alone, unless two catalogs share it. Chinese is then told apart by script,
     * so Hong Kong and Macao read the Traditional catalog and Singapore the Simplified.
     */
    private fun qualifier(tag: String, tags: List<String>): String {
        if (tag == SOURCE) return "values"
        val language = tag.substringBefore('-')
        val region = tag.substringAfter('-', "")
        if (region.isEmpty() || tags.count { it.substringBefore('-') == language } == 1) return "values-$language"
        if (language == "zh") return "values-b+zh+" + if (region in setOf("TW", "HK", "MO")) "Hant" else "Hans"
        return "values-$language-r$region"
    }

    private companion object {
        const val SOURCE = "en"
        val PLACEHOLDER = Regex("""\{([A-Za-z_][A-Za-z0-9_]*)\}""")
        val PLURAL_FORMS = setOf("zero", "one", "two", "few", "many", "other")
    }
}
