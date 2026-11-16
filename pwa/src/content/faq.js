// Field FAQ shown from the landing page ("Need assistance?").
// Agreed at the Science Week data session (11 Nov 2026): every stumbling block testers report
// is logged and added here. Keep answers short and in the technician's words.

export const SUPPORT_EMAIL = 'DataSciences@nrf.ac.za';

export const FAQ = [
  {
    q: 'Do I need signal to use FDS in the field?',
    a: 'Only to sign in for the first time and to download your stations. After that you can start a visit with no signal. Everything you enter is saved on the device and sends by itself when the signal returns. Swapping a sensor or adding a new one still needs signal.',
  },
  {
    q: 'How long do I stay signed in?',
    a: '60 days on the same device. If your sign-in runs out during a visit, your work stays on the device. Sign in again when you have signal and it will send.',
  },
  {
    q: 'Where can I see work that has not been sent yet?',
    a: 'Open Queue. It lists everything waiting to send. If something could not be sent, the reason is shown there and you can try again.',
  },
  {
    q: "I can't find my station.",
    a: 'Check you are in the right stream on the home page (Rain gauges, Meteorological or Groundwater). Technicians only see the stations assigned to them. If a station is missing, ask your team lead to assign it to you.',
  },
  {
    q: 'My logger file has a column FDS does not recognise.',
    a: 'Nothing is lost. FDS flags the column for a data manager, who matches it to a standard phenomenon name in Pheno. The file is then read again and the data appears.',
  },
  {
    q: 'The sensor has no serial number.',
    a: 'Enter its asset number instead. Soil and leaf wetness probes with neither can be told apart by a position label, such as "10 cm depth".',
  },
  {
    q: 'A calibration check failed. What do I record?',
    a: 'Choose what was done: an offset applied in the datalogger, raw values kept with no offset, or the sensor marked for replacement or factory calibration. If you applied an offset, enter the total offset now set in the logger.',
  },
  {
    q: 'How do I report a problem or suggest a change?',
    a: 'Email the data science team at DataSciences@nrf.ac.za, or tell your team lead. Give the date, the station, what you were doing and what went wrong. Every stumbling block is logged and answered here.',
  },
];
