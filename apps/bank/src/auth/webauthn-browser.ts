import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
Object.assign(window, { gekko: { startAuthentication, startRegistration } });
