// Public settings for the Mockingjay app. Nothing here is secret:
// - the Apps Script URL only answers requests that carry a valid private link
// - Firebase web settings are public by design; Firestore's security rules
//   (firestore.rules) and the sign-in from Apps Script protect the data
// - the Web Push key is the public half of the key pair
window.MJ_CONFIG = {
  API_URL: 'https://script.google.com/macros/s/AKfycbxt9d1Nkm0TPv5q1_Kgno9XieOA5gQx5LzwzQFb-JrXFlPk52Vf-JwLxotk8MdTF5I/exec',
  FIREBASE: {
    config: {
      apiKey: 'AIzaSyDqQyYDltABVSwv_Dor0YeAz_Nqdqo0DtE',
      authDomain: 'mockingjay-ce27e.firebaseapp.com',
      projectId: 'mockingjay-ce27e',
      storageBucket: 'mockingjay-ce27e.firebasestorage.app',
      messagingSenderId: '58390835259',
      appId: '1:58390835259:web:a405ec34641ca168e8ac1e'
    },
    vapidKey: 'BIQsLHqN9r87JyDXi6hCsapJmh2LaxQGrX67X_c72KBqlMboAWVOT4eiJvI_SPm6DeRFUlj7UjZ67-XbhF70BJ0'
  }
};
