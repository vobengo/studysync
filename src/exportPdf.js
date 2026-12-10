'use strict';
const PDFDocument = require('pdfkit');

// Builds a readable PDF copy of a student's data. Resolves to a Buffer.
function buildDataPdf(data) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50, info: { Title: 'My CampusLink data' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const heading = (text) => { doc.moveDown(0.8).font('Helvetica-Bold').fontSize(14).fillColor('#0f7a4d').text(text).moveDown(0.3); };
    const body = () => doc.font('Helvetica').fontSize(10.5).fillColor('#1d2733');
    const line = (label, value) => {
      body().font('Helvetica-Bold').text(label + ': ', { continued: true });
      doc.font('Helvetica').text(value === null || value === undefined || value === '' ? '-' : String(value));
    };
    const empty = () => body().fillColor('#5b6b7a').text('Nothing stored.');

    doc.font('Helvetica-Bold').fontSize(22).fillColor('#0f7a4d').text('CampusLink: my data');
    body().fillColor('#5b6b7a').text('Created ' + data.exported_at);

    heading('Profile');
    const p = data.profile || {};
    line('Name', p.name); line('Email', p.email); line('Phone', p.phone);
    line('Course', p.course); line('Level', p.level);
    line('Email verified', p.email_verified ? 'yes' : 'no');
    line('Joined', p.created_at); line('Agreed to terms', p.consented_at);

    heading('Rooms you created (' + data.rooms_owned.length + ')');
    if (!data.rooms_owned.length) empty();
    for (const r of data.rooms_owned) {
      body().font('Helvetica-Bold').text(r.title);
      doc.font('Helvetica').text([r.course_code, r.topic, r.starts_at, r.duration_min ? r.duration_min + ' min' : ''].filter(Boolean).join('  |  ')).moveDown(0.4);
    }

    heading('Rooms you joined (' + data.rooms_joined.length + ')');
    if (!data.rooms_joined.length) empty();
    for (const r of data.rooms_joined) { body().text(r.title + '  (joined ' + r.joined_at + ')'); }

    heading('Messages you sent (' + data.messages.length + ')');
    if (!data.messages.length) empty();
    for (const m of data.messages) {
      body().fillColor('#5b6b7a').fontSize(9).text(m.created_at + '  |  room ' + m.room_id);
      body().text(m.body).moveDown(0.4);
    }

    heading('Links you shared (' + data.resources_shared.length + ')');
    if (!data.resources_shared.length) empty();
    for (const r of data.resources_shared) {
      body().font('Helvetica-Bold').text(r.title);
      doc.font('Helvetica').text(r.url + '  (' + r.created_at + ')').moveDown(0.4);
    }

    doc.end();
  });
}

module.exports = { buildDataPdf };
