Pod::Spec.new do |s|
  s.name           = 'SleepClock'
  s.version        = '1.0.0'
  s.summary        = 'A clock that keeps counting while the device sleeps'
  s.description    = 'Milliseconds since boot, including time asleep, for the lock delay.'
  s.license        = 'MIT'
  s.author         = 'MyQRLWallet'
  s.homepage       = 'https://github.com/DigitalGuards/myqrlwallet-app'
  s.platforms      = {
    :ios => '16.4'
  }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/DigitalGuards/myqrlwallet-app.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = "**/*.{h,m,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
