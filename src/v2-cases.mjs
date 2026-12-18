// Isolated sensitivity case. Parameters are not calibrated vehicle data.
export const reentryCase = {
  scenario: 'single', initialSpeedKmh: 80, handlePosition: -100,
  inertia: 50, actuatorTau: 0.04, lowMu: 0.12,
  zones: [{ start: 72.3, end: 77.3, mu: 0.005 }],
};
