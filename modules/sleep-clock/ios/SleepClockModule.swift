import ExpoModulesCore
import Darwin

// mach_continuous_time(): ticks of a monotonic clock that keeps counting while
// the system is asleep (Apple's mach_time.h documentation; mach_absolute_time
// stops during sleep). The timebase converts ticks to nanoseconds. Setting the
// wall clock does not change it.
public class SleepClockModule: Module {
  private static let timebase: mach_timebase_info_data_t = {
    var info = mach_timebase_info_data_t()
    mach_timebase_info(&info)
    return info
  }()

  public func definition() -> ModuleDefinition {
    Name("SleepClock")

    Function("elapsedMs") { () -> Double in
      let info = SleepClockModule.timebase
      guard info.denom != 0 else { return -1 }
      let nanos = Double(mach_continuous_time()) * Double(info.numer) / Double(info.denom)
      return nanos / 1_000_000
    }
  }
}
