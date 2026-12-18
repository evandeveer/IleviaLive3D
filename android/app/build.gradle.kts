// Appli Android : le site ilevia-live-map.web.app en plein écran (WebView), comme l'appli iOS.
plugins {
    id("com.android.application")
}

// Clé de signature fournie par le workflow (secrets GitHub) ; sans elle, l'APK est signé avec la clé de débogage
// de la machine qui le construit : il s'installe, mais chaque nouvelle version demande de désinstaller la précédente.
val keystoreFile = System.getenv("ANDROID_KEYSTORE_FILE")?.let { file(it) }?.takeIf { it.exists() }

android {
    namespace = "fr.ilevialive.app"
    compileSdk = 34

    defaultConfig {
        applicationId = "fr.ilevialive.app"
        minSdk = 24
        targetSdk = 34
        versionCode = (System.getenv("GITHUB_RUN_NUMBER") ?: "1").toInt()
        versionName = System.getenv("APP_VERSION") ?: "1.0.0"
    }

    signingConfigs {
        if (keystoreFile != null) {
            create("release") {
                storeFile = keystoreFile
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = if (keystoreFile != null) signingConfigs.getByName("release") else signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}
