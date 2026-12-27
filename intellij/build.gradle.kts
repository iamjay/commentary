import org.jetbrains.intellij.platform.gradle.TestFrameworkType
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
   id("org.jetbrains.kotlin.jvm") version "2.4.10"
   id("org.jetbrains.intellij.platform") version "2.20.1"
}

group = "io.github.iamjay"
version = "0.3.0"

repositories {
   mavenCentral()
   intellijPlatform { defaultRepositories() }
}

// The web browser is a plugin of its own since 2026.3, and an IDE installs it on first
// use into its own plugins folder, so it is not inside the application bundle.
val jcefPath = providers.gradleProperty("jcefPath").orElse(
   providers.systemProperty("user.home").map {
      "$it/Library/Application Support/JetBrains/IntelliJIdea2026.3/plugins/jcef-plugin"
   }
)

dependencies {
   intellijPlatform {
      local(providers.gradleProperty("ideaPath"))
      localPlugin(jcefPath)
      testFramework(TestFrameworkType.Platform)
   }
   testImplementation("junit:junit:4.13.2")
}

kotlin {
   compilerOptions { jvmTarget = JvmTarget.JVM_25 }
}

java {
   sourceCompatibility = JavaVersion.VERSION_25
   targetCompatibility = JavaVersion.VERSION_25
}

intellijPlatform {
   buildSearchableOptions = false
   instrumentCode = false
   pluginConfiguration {
      ideaVersion {
         sinceBuild = "263"
         untilBuild = provider { null }
      }
   }
}

tasks.processResources {
   // The page is shared with other editors, so it lives outside this project.
   from("../web") { into("web") }
   from("../LICENSE") { into("META-INF") }
}

tasks.runIde {
   // The sandbox gets its own port and key, so it can run beside the IDE you work in.
   systemProperty("commentary.port", "41978")
   systemProperty("commentary.home", layout.buildDirectory.dir("sandbox-home").get().asFile.path)
   systemProperty("idea.trust.all.projects", "true")
   systemProperty("ide.show.tips.on.startup.default.value", "false")
   systemProperty("jb.consents.confirmation.enabled", "false")
   // -PpageDebugPort=9333 lets browser developer tools attach to the page.
   providers.gradleProperty("pageDebugPort").orNull?.let { systemProperty("ide.browser.jcef.debug.port", it) }
}

tasks.test {
   // The server starts with the first test project, before a test could redirect it.
   systemProperty("commentary.port", "0")
   systemProperty("commentary.home", temporaryDir.resolve("home").path)
}
