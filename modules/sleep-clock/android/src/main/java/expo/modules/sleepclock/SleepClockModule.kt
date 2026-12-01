package expo.modules.sleepclock

import android.os.SystemClock
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

// SystemClock.elapsedRealtime(): milliseconds since boot, including time spent
// in deep sleep (Android documentation for SystemClock). It is not changed by
// setting the wall clock.
class SleepClockModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("SleepClock")

    Function("elapsedMs") {
      SystemClock.elapsedRealtime().toDouble()
    }
  }
}
